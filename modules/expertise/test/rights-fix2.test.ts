import { describe, expect, it } from "vitest";
import { exportPack, filterPackByRights } from "../src/export-filter.ts";
import { ExpertPackSchema, type ExpertPack } from "../src/pack-schema.ts";
import { RIGHTS_PURPOSES, SourceRightsSchema, evaluateSourceRights, exportDenied, isLicenseExpired, isReviewOverdue, redistributionCeiling, retentionPolicyOf, shareCeilingOfRights, type RightsPurpose, type SourceRights } from "../src/rights.ts";
import { NOW, publicSource, rights, setAt, validPack, type Raw } from "./fixtures.ts";

/**
 * Fiks-runde 2: A-D1 (rettighetsporten var fail-open for ukjent `purpose` og for tilstandsstrenger utenfor `granted|denied|unknown`) og A-D5 (uparsbar dato = utloept/forfalt).
 * Syntetiske fixturer. Raa objekter (ikke skjema-parset) brukes med vilje: porten maa feile lukket ogsaa naar kalleren omgaar skjemaet.
 */
const R = (over: Raw = {}): SourceRights => SourceRightsSchema.parse(rights(over));
/** Rettighetsobjekt som IKKE har gaatt gjennom skjemaet (kalleren omgaar validering). */
const raw = (over: Raw = {}): SourceRights => ({ ...R(), ...over }) as unknown as SourceRights;
const parsePack = (r: Raw): ExpertPack => ExpertPackSchema.parse(r);

/** Ugyldig for BAADE `evaluateSourceRights` (formaal: access/raw_retention/durable_storage/share/export) og `filterPackByRights` (filterformaal: durable/share/export). */
const COMMON_BAD_PURPOSES: Array<[string, unknown]> = [
  ["undefined", undefined],
  ["null", null],
  ["tom streng", ""],
  ["feil kasus", "EXPORT"],
  ["flertall", "exports"],
  ["etterfulgt av mellomrom", "export "],
  ["prototypemedlem constructor", "constructor"],
  ["prototypemedlem __proto__", "__proto__"],
  ["prototypemedlem toString", "toString"],
  ["prototypemedlem hasOwnProperty", "hasOwnProperty"],
  ["tall", 1],
  ["objekt", {}],
  ["array med gyldig verdi", ["export"]],
  ["objekt som gaar for aa vaere streng", { toString: () => "export" }],
  ["innpakket streng", Object("export")]
];
/** Filterformaal som ikke er rettighetsformaal (kun filteret kjenner `durable`). */
const BAD_RIGHTS_PURPOSES: Array<[string, unknown]> = [...COMMON_BAD_PURPOSES, ["filterformaalet durable er ikke et rettighetsformaal", "durable"]];
/** Rettighetsformaal som ikke er filterformaal (filteret tillater kun durable/share/export). */
const BAD_FILTER_PURPOSES: Array<[string, unknown]> = [
  ...COMMON_BAD_PURPOSES,
  ["rettighetsformaalet durable_storage er ikke et filterformaal", "durable_storage"],
  ["rettighetsformaalet raw_retention er ikke et filterformaal", "raw_retention"],
  ["rettighetsformaalet access er ikke et filterformaal", "access"]
];

describe("A-D1: ukjent eller manglende `purpose` kaster RangeError(invalid_purpose) i stedet for aa gi en beslutning", () => {
  it("evaluateSourceRights kaster for hver ugyldig purpose - ogsaa for en kilde som er helt nektet", () => {
    const denied = R({ access: "denied", retention: "denied", derivative: "denied", redistribution: "none", export: "denied" });
    for (const [name, bad] of BAD_RIGHTS_PURPOSES) {
      const purpose = bad as RightsPurpose;
      expect(() => evaluateSourceRights(R(), { purpose, now: NOW, target_scope: "global" }), `${name}/ren`).toThrow(new RangeError("invalid_purpose"));
      expect(() => evaluateSourceRights(denied, { purpose, now: NOW, target_scope: "global" }), `${name}/nektet`).toThrow(new RangeError("invalid_purpose"));
    }
  });

  it("ctx uten purpose-felt kaster ogsaa", () => {
    expect(() => evaluateSourceRights(R({ export: "denied" }), { now: NOW, target_scope: "global" } as unknown as { purpose: RightsPurpose; now: Date })).toThrow(new RangeError("invalid_purpose"));
  });

  it("kontroll: hver gyldig purpose gir fortsatt en beslutning (unntaket skyldes purpose, ikke kilden)", () => {
    for (const purpose of RIGHTS_PURPOSES) {
      expect(evaluateSourceRights(R(), { purpose, now: NOW, target_scope: "global" }), purpose).toEqual({ allowed: true, reasons: [] });
    }
    expect(evaluateSourceRights(R({ export: "denied" }), { purpose: "export", now: NOW, target_scope: "global" }).reasons).toEqual(["export_denied"]);
  });

  it("ugyldig `now` har fortsatt forrang og samme feil som for (gyldig purpose)", () => {
    expect(() => evaluateSourceRights(R(), { purpose: "export", now: new Date(Number.NaN), target_scope: "global" })).toThrow(new RangeError("invalid_now"));
  });

  it("filterPackByRights beholder ALDRI en pakke med nektet eksport naar purpose er ugyldig: den kaster", () => {
    const base = validPack();
    for (const i of [0, 1]) setAt(base, ["sources", i, "rights"], rights({ export: "denied", derivative: "denied", redistribution: "unknown" }));
    const pack = parsePack(base);
    // Kontroll: med gyldig purpose er alt borte.
    expect(filterPackByRights(pack, { now: NOW, purpose: "export" }).pack).toBeNull();
    for (const [name, bad] of BAD_FILTER_PURPOSES) {
      expect(() => filterPackByRights(pack, { now: NOW, purpose: bad as "export" }), name).toThrow(new RangeError("invalid_purpose"));
    }
    // Kontroll: hvert GYLDIG filterformaal gir et resultat (unntaket skyldes formaalet).
    for (const purpose of ["durable", "share", "export"] as const) expect(() => filterPackByRights(pack, { now: NOW, purpose }), purpose).not.toThrow();
  });

  it("purpose kontrolleres ogsaa naar pakken ikke har noen kilder aa teste (ingen stille gjennomslipp)", () => {
    const pack = parsePack(validPack());
    const noSources = { ...pack, sources: [] } as ExpertPack;
    for (const [name, bad] of BAD_FILTER_PURPOSES) expect(() => filterPackByRights(noSources, { now: NOW, purpose: bad as "export" }), name).toThrow(new RangeError("invalid_purpose"));
  });

  it("exportPack tvinger purpose=export og kaster ikke, selv om kallerens ctx har en ugyldig purpose (feltet overstyres)", () => {
    const pack = parsePack(validPack());
    const out = exportPack(pack, { now: NOW, purpose: "garbage" } as unknown as { now: Date });
    expect(out.pack).not.toBeNull();
  });
});

const STATE_FIELDS = ["access", "retention", "derivative", "export"] as const;
const BAD_STATES: Array<[string, unknown]> = [
  ["maybe", "maybe"],
  ["Granted (stor forbokstav)", "Granted"],
  ["GRANTED", "GRANTED"],
  ["Denied", "Denied"],
  ["granted med etterfolgende mellomrom", "granted "],
  ["undefined", undefined],
  ["null", null],
  ["tom streng", ""],
  ["tall", 1],
  ["true", true],
  ["objekt", {}],
  ["prototypemedlem constructor", "constructor"]
];

/** Hvilke formaal et felt er relevant for (mot `evaluateSourceRights`). */
const RELEVANT: Record<(typeof STATE_FIELDS)[number], RightsPurpose[]> = {
  access: [...RIGHTS_PURPOSES],
  retention: ["raw_retention"],
  derivative: ["durable_storage", "share", "export"],
  export: ["export"]
};

describe("A-D1: tilstand utenfor granted|denied|unknown er IKKE-gitt (`<felt>_unknown`), aldri stille tillatt", () => {
  it.each(STATE_FIELDS)("%s: hver ugyldig tilstand gir <felt>_unknown og nekter for hvert formaal feltet gjelder", (field) => {
    for (const [name, bad] of BAD_STATES) {
      const r = raw({ [field]: bad });
      for (const purpose of RELEVANT[field]) {
        const d = evaluateSourceRights(r, { purpose, now: NOW, target_scope: "global" });
        expect(d.allowed, `${field}=${name}/${purpose}`).toBe(false);
        expect(d.reasons, `${field}=${name}/${purpose}`).toEqual([`${field}_unknown`]);
      }
    }
  });

  it.each(STATE_FIELDS)("%s: et felt som ikke gjelder formaalet paavirker det ikke (kontroll mot overfeiing)", (field) => {
    const others = RIGHTS_PURPOSES.filter((p) => !RELEVANT[field].includes(p));
    for (const purpose of others) {
      const d = evaluateSourceRights(raw({ [field]: "maybe" }), { purpose, now: NOW, target_scope: "global", retrieved_at: "2026-11-01T00:00:00.000Z" });
      expect(d, `${field}/${purpose}`).toEqual({ allowed: true, reasons: [] });
    }
  });

  it.each(STATE_FIELDS)("%s: `denied` gir fortsatt <felt>_denied og `unknown` <felt>_unknown (kontroll: tilordningen er ikke endret)", (field) => {
    for (const purpose of RELEVANT[field]) {
      expect(evaluateSourceRights(raw({ [field]: "denied" }), { purpose, now: NOW, target_scope: "global" }).reasons, `${field}/${purpose}/denied`).toEqual([`${field}_denied`]);
      expect(evaluateSourceRights(raw({ [field]: "unknown" }), { purpose, now: NOW, target_scope: "global" }).reasons, `${field}/${purpose}/unknown`).toEqual([`${field}_unknown`]);
      expect(evaluateSourceRights(raw({ [field]: "granted" }), { purpose, now: NOW, target_scope: "global" }).reasons, `${field}/${purpose}/granted`).toEqual([]);
    }
  });

  it("redistribution utenfor de seks nivaaene regnes som ukjent (nekter varig lagring/deling/eksport) og kaster ikke", () => {
    for (const bad of ["maybe", "Company", "UNRESTRICTED", undefined, null, "", 1, {}, "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const r = raw({ redistribution: bad });
      for (const purpose of ["durable_storage", "share", "export"] as const) {
        const d = evaluateSourceRights(r, { purpose, now: NOW, target_scope: "private" });
        expect(d.allowed, `${String(bad)}/${purpose}`).toBe(false);
        expect(d.reasons, `${String(bad)}/${purpose}`).toContain("redistribution_unknown");
      }
      // access/raw_retention bryr seg ikke om redistribusjon.
      expect(evaluateSourceRights(r, { purpose: "access", now: NOW }).allowed, String(bad)).toBe(true);
      expect(evaluateSourceRights(r, { purpose: "raw_retention", now: NOW }).allowed, String(bad)).toBe(true);
    }
  });

  it("redistributionCeiling: kun egne nivaaer gir en grense; alt annet (ogsaa prototypemedlemmer) gir `none`", () => {
    expect(redistributionCeiling("unrestricted")).toBe("global");
    expect(redistributionCeiling("empire")).toBe("empire");
    expect(redistributionCeiling("company")).toBe("company");
    expect(redistributionCeiling("business_unit")).toBe("business_unit");
    expect(redistributionCeiling("none")).toBe("private");
    expect(redistributionCeiling("unknown")).toBe("none");
    for (const bad of ["maybe", "Company", "constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "", undefined, null, 1, {}, ["company"]]) {
      expect(redistributionCeiling(bad as never), String(bad)).toBe("none");
    }
  });

  it("shareCeilingOfRights er aldri `global` for ugyldig tilstand i et felt som styrer varig lagring", () => {
    expect(shareCeilingOfRights(R(), NOW)).toBe("global");
    for (const field of ["access", "derivative", "redistribution"] as const) {
      for (const [name, bad] of BAD_STATES) {
        expect(shareCeilingOfRights(raw({ [field]: bad }), NOW), `${field}=${name}`).toBe("none");
      }
    }
  });

  it("exportDenied er allerede fail-closed for ugyldig eksporttilstand (kontroll)", () => {
    expect(exportDenied(R(), NOW)).toBe(false);
    for (const [name, bad] of BAD_STATES) expect(exportDenied(raw({ export: bad }), NOW), name).toBe(true);
  });

  it("retentionPolicyOf: tilstand utenfor granted|denied|unknown er `unknown`, aldri ubegrenset/tidsbegrenset", () => {
    const retrieved = "2026-11-01T00:00:00.000Z";
    expect(retentionPolicyOf(R(), retrieved)).toEqual({ kind: "unlimited" });
    expect(retentionPolicyOf(R({ retention: "denied" }), retrieved)).toEqual({ kind: "denied" });
    expect(retentionPolicyOf(R({ retention: "unknown" }), retrieved)).toEqual({ kind: "unknown" });
    for (const [name, bad] of BAD_STATES) expect(retentionPolicyOf(raw({ retention: bad }), retrieved), name).toEqual({ kind: "unknown" });
    // Selv med retention_days satt (som skjemaet ikke ville latt passere for en ikke-gitt retensjon) er en ugyldig tilstand aldri `until`.
    expect(retentionPolicyOf(raw({ retention: "maybe", retention_days: 30 }), retrieved)).toEqual({ kind: "unknown" });
  });
});

describe("A-D1: filteret utelukker kilder med ugyldig tilstand (fail-closed) i stedet for aa la dem passere", () => {
  const packWith = (over: Raw): ExpertPack => {
    // Skjemaet avviser ugyldig tilstand: bygg pakken gyldig og bytt ut rettighetene etterpaa (kalleren omgaar skjemaet).
    const parsed = parsePack(validPack());
    const sources = parsed.sources.map((s, i) => (i === 1 ? ({ ...s, rights: rights(over) } as unknown as typeof s) : s));
    return { ...parsed, sources } as ExpertPack;
  };

  it.each([
    ["export", { export: "Granted" }, "export", ["export_unknown"]],
    ["export", { export: undefined }, "export", ["export_unknown"]],
    ["derivative", { derivative: "maybe" }, "durable", ["derivative_unknown"]],
    ["derivative", { derivative: null }, "share", ["derivative_unknown"]],
    ["access", { access: "GRANTED" }, "export", ["access_unknown"]],
    ["redistribution", { redistribution: "maybe" }, "share", ["redistribution_unknown"]]
  ] as const)("%s ugyldig (%j) ved %s: kilden src-std er utelukket med %j; c-001 beholdes", (_f, over, purpose, reasons) => {
    const pack = packWith(over);
    const out = filterPackByRights(pack, { now: NOW, purpose });
    expect(out.pack, "pakken beholdes delvis").not.toBeNull();
    expect(out.pack!.sources.map((s) => s.source_id)).toEqual(["src-gov"]);
    expect(out.pack!.claims.map((c) => c.claim_id)).toEqual(["c-001"]);
    const src = out.excluded.find((e) => e.kind === "source" && e.id === "src-std");
    expect(src, "kilden er utelukket").toBeDefined();
    for (const reason of reasons) expect(src!.reasons).toContain(reason);
  });

  it("begge kilder med ugyldig eksporttilstand: ingenting eksporteres (pack = null)", () => {
    const parsed = parsePack(validPack());
    const sources = parsed.sources.map((s) => ({ ...s, rights: rights({ export: "maybe" }) }) as unknown as typeof s);
    const out = exportPack({ ...parsed, sources } as ExpertPack, { now: NOW });
    expect(out.pack).toBeNull();
    expect(out.excluded.filter((e) => e.kind === "source").map((e) => e.reasons)).toEqual([["export_unknown"], ["export_unknown"]]);
  });

  it("kontroll: samme pakke med gyldige `granted`-rettigheter eksporteres uendret", () => {
    const pack = parsePack(validPack());
    expect(exportPack(pack, { now: NOW }).excluded).toEqual([]);
    // publicSource-fixturen brukes bare for aa dokumentere at utgangspunktet er en vanlig offentlig kilde.
    expect(publicSource("x")["rights"]).toEqual(rights());
  });
});

describe("A-D5: uparsbar dato er fail-closed (utloept/forfalt), ikke `gyldig`", () => {
  it("isLicenseExpired: ikke-tolkbar license_expires_at regnes som utloept; null er aldri utloept", () => {
    for (const bad of ["garbage", "", "2026-02-30T00:00:00Z", "9999-99-99T99:99:99Z", "not-a-date"]) {
      expect(isLicenseExpired({ ...R(), license_expires_at: bad } as SourceRights, NOW), bad).toBe(true);
    }
    expect(isLicenseExpired({ ...R(), license_expires_at: null }, NOW)).toBe(false);
    // Kontroll: en tolkbar dato i fremtiden er ikke utloept (garbage-grenen er altsaa ikke bare `true` for alt).
    expect(isLicenseExpired({ ...R(), license_expires_at: "2099-01-01T00:00:00.000Z" }, NOW)).toBe(false);
  });

  it("isReviewOverdue: ikke-tolkbar review_due_at regnes som forfalt; null er aldri forfalt", () => {
    for (const bad of ["garbage", "", "2026-02-30", "2026-13-01", "not-a-date"]) {
      expect(isReviewOverdue({ ...R(), review_due_at: bad } as SourceRights, NOW), bad).toBe(true);
    }
    expect(isReviewOverdue({ ...R(), review_due_at: null }, NOW)).toBe(false);
    expect(isReviewOverdue({ ...R(), review_due_at: "2099-01-01" }, NOW)).toBe(false);
  });

  it("uparsbar lisensdato stenger alle formaal i evaluateSourceRights (ikke bare funksjonen alene)", () => {
    const bad = { ...R(), license_expires_at: "garbage" } as SourceRights;
    for (const purpose of RIGHTS_PURPOSES) {
      expect(evaluateSourceRights(bad, { purpose, now: NOW, target_scope: "global", retrieved_at: "2026-11-01T00:00:00.000Z" }).reasons, purpose).toContain("license_expired");
    }
    const overdue = { ...R(), review_due_at: "garbage" } as SourceRights;
    for (const purpose of ["raw_retention", "durable_storage", "share", "export"] as const) {
      expect(evaluateSourceRights(overdue, { purpose, now: NOW, target_scope: "global", retrieved_at: "2026-11-01T00:00:00.000Z" }).reasons, purpose).toContain("license_review_overdue");
    }
  });
});

describe("Delta-review A-E1: ugyldig `retention_days` (uparset input) er fail-closed, aldri «ikke utloept»/ubegrenset", () => {
  const BAD_DAYS: Array<[string, unknown]> = [["undefined", undefined], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY], ["0", 0], ["negativt", -5], ["brøk", 1.5], ["over taket", 36_501], ["streng", "30"], ["objekt", {}]];

  it.each(BAD_DAYS)("evaluateSourceRights/raw_retention: retention_days = %s gir retention_days_invalid (ikke tillatt)", (_name, days) => {
    const out = evaluateSourceRights(raw({ retention: "granted", retention_days: days }), { purpose: "raw_retention", now: NOW, retrieved_at: new Date(NOW.getTime() - 86_400_000).toISOString() });
    expect(out.allowed).toBe(false);
    expect(out.reasons).toContain("retention_days_invalid");
  });

  it.each(BAD_DAYS)("retentionPolicyOf: retention_days = %s er `unknown` (aldri unlimited eller et NaN-vindu)", (_name, days) => {
    expect(retentionPolicyOf(raw({ retention: "granted", retention_days: days }), new Date(NOW.getTime() - 86_400_000).toISOString())).toEqual({ kind: "unknown" });
  });

  it("kontroll: null (ubegrenset), 1 og 36500 er gyldige og gir som før", () => {
    const retrieved = new Date(NOW.getTime() - 86_400_000).toISOString();
    expect(retentionPolicyOf(raw({ retention: "granted", retention_days: null }), retrieved)).toEqual({ kind: "unlimited" });
    expect(retentionPolicyOf(raw({ retention: "granted", retention_days: 1 }), retrieved).kind).toBe("until");
    expect(retentionPolicyOf(raw({ retention: "granted", retention_days: 36_500 }), retrieved).kind).toBe("until");
    expect(evaluateSourceRights(raw({ retention: "granted", retention_days: 36_500 }), { purpose: "raw_retention", now: NOW, retrieved_at: retrieved }).reasons).not.toContain("retention_days_invalid");
    expect(evaluateSourceRights(raw({ retention: "granted", retention_days: null }), { purpose: "raw_retention", now: NOW, retrieved_at: retrieved }).reasons).not.toContain("retention_days_invalid");
  });
});

