import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CodeSchema, IsoTimeSchema, LabelSchema, OutcomeStateSchema, RefSchema, SemverSchema } from "../src/learning-events.ts";
import { FREE_TEXT_PROBES, MAX_LEAF_ARRAY, MAX_LEAF_NUMBER, MAX_LEAF_STRING, leafViolations } from "./wpci0-schema-walk.ts";

/**
 * WP-CI0 fiks-runde 1 (L2): SELVTEST AV STRUKTURVAKTEN (`wpci0-schema-walk.ts`). Vakten er bare verdt noe hvis den feller det den skal felle. Reviewen fant at den godtok (1) en regex som aksepterer alt og den eksporterte `LabelSchema` (120 tegn fritekst
 * med skjulte Unicode-tegn), (2) et «begrenset» tall uten endelig grense (`max(Infinity)`, `max(NaN)`, ±1e308), og at union- og catchall-grenene ikke hadde noen selvtest (mutantene SW08 og SW09 overlevde). Hver gren har nå en selvtest med positiv kontroll.
 */
const strict = (shape: Record<string, z.ZodTypeAny>): z.ZodTypeAny => z.object(shape).strict();
const REGEXED = z.string().max(40).regex(/^[a-z]+$/);
const found = (schema: z.ZodTypeAny): string[] => leafViolations(schema);
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PROBE_NOTICE = "strengen godtar fritekst- eller skjulttegn-prøvene [";

describe("strukturvakt: prøvestrengene (fritekst og skjulte tegn) feller en streng hvis form likevel godtar dem", () => {
  it("prøvene er de ni pinnede, distinkte og bygget av de riktige kodepunktene (ikke en tom eller svekket liste)", () => {
    expect(FREE_TEXT_PROBES.map(([label]) => label)).toEqual([
      "fritekst med mellomrom",
      "to ord",
      "ikke-ASCII-bokstaver",
      "myk bindestrek",
      "bare myk bindestrek",
      "variasjonsvelger",
      "tag-tegn",
      "fullbredde-@",
      "fullbredde-sifre"
    ]);
    const probes = FREE_TEXT_PROBES.map(([, probe]) => probe);
    expect(new Set(probes).size).toBe(probes.length);
    const codes = (label: string): number[] => [...(FREE_TEXT_PROBES.find(([l]) => l === label)?.[1] ?? "")].map((c) => c.codePointAt(0) as number);
    expect(codes("ikke-ASCII-bokstaver")).toEqual([0xe6, 0xf8, 0xe5]);
    expect(codes("myk bindestrek")).toEqual([0x61, 0xad, 0x62]);
    expect(codes("bare myk bindestrek")).toEqual([0xad]);
    expect(codes("variasjonsvelger")).toEqual([0x61, 0xfe0f]);
    expect(codes("tag-tegn")).toEqual([0x61, 0xe0041]);
    expect(codes("fullbredde-@")).toEqual([0x61, 0xff20, 0x62]);
    expect(codes("fullbredde-sifre")).toEqual([0x6e, ...Array.from({ length: 9 }, (_, i) => 0xff11 + i)]);
    expect(codes("to ord")).toEqual([...("to ord")].map((c) => c.codePointAt(0) as number));
    expect(probes[0]).toContain(" ");
    expect(probes[0]?.length).toBeGreaterThan(30);
    expect(MAX_LEAF_STRING).toBe(140);
    expect(MAX_LEAF_ARRAY).toBe(100);
    expect(MAX_LEAF_NUMBER).toBe(1e12);
  });

  it("selvtest per prøve: et skjema som godtar NØYAKTIG denne prøven (regex + tak) feller vakten og navngir prøven", () => {
    for (const [label, probe] of FREE_TEXT_PROBES) {
      const accepting = z.string().max(140).regex(new RegExp(`^${escapeRegExp(probe)}$`, "u"));
      expect(accepting.safeParse(probe).success, label).toBe(true);
      const v = found(strict({ a: accepting }));
      expect(v, label).toHaveLength(1);
      expect(v[0], label).toContain(`a: ${PROBE_NOTICE}`);
      expect(v[0], label).toContain(label);
      // ...og et skjema som avviser prøven (en snever ASCII-regex) er ikke et funn.
      expect(found(strict({ a: z.string().max(140).regex(/^[a-z]{3,9}$/) })), label).toEqual([]);
    }
  });

  it("en regex som aksepterer alt (eller nesten alt) feller vakten selv med regex og lengdetak: punktum-stjerne, punktum, [\\s\\S], bare-lengde, ikke-linjeskift, \\S, bokstaver med mellomrom, \\p{L}", () => {
    const permissive: Array<[string, RegExp]> = [
      [".*", /.*/],
      [".", /./],
      ["^[\\s\\S]*$", /^[\s\S]*$/],
      ["^.{0,120}$", /^.{0,120}$/],
      ["^[^\\n]+$", /^[^\n]+$/],
      ["^\\S+$", /^\S+$/],
      ["^[A-Za-z0-9 ]+$", /^[A-Za-z0-9 ]+$/],
      ["^[A-Za-z ,.]+$", /^[A-Za-z ,.]+$/],
      ["^\\p{L}+$", /^\p{L}+$/u]
    ];
    for (const [label, regex] of permissive) {
      const schema = strict({ a: z.string().max(120).regex(regex) });
      const v = found(schema);
      expect(v.length, label).toBe(1);
      expect(v[0], label).toContain(`a: ${PROBE_NOTICE}`);
    }
  });

  it("positiv kontroll: de lovlige byggeklossene (ref, kode, semver, ISO-tid, enum, regex-alfabeter) og snevre regexer er ingen funn", () => {
    for (const [label, schema] of [
      ["RefSchema", RefSchema],
      ["CodeSchema", CodeSchema],
      ["SemverSchema", SemverSchema],
      ["IsoTimeSchema", IsoTimeSchema],
      ["OutcomeStateSchema", OutcomeStateSchema],
      ["alfabet", z.string().max(64).regex(/^[A-Za-z0-9._:-]{1,64}$/)],
      ["aktør", z.string().max(140).regex(/^(?:user|service|device):[A-Za-z0-9._-]{1,128}$/)]
    ] as Array<[string, z.ZodTypeAny]>) expect(found(strict({ a: schema })), label).toEqual([]);
  });
});

describe("strukturvakt: LabelSchema (120 tegn fritekst) er forbudt som blad, uansett pakking", () => {
  it("LabelSchema direkte, valgfri, nullable, i en liste, i en union og nøstet feller vakten, med regex og lengdetak til tross", () => {
    expect(LabelSchema.safeParse("Dette er en setning med mellomrom").success).toBe(true);
    const placements: Array<[string, z.ZodTypeAny, string]> = [
      ["direkte", strict({ title: LabelSchema }), "title:"],
      ["valgfri", strict({ title: LabelSchema.optional() }), "title:"],
      ["nullable", strict({ title: LabelSchema.nullable() }), "title:"],
      ["valgfri og nullable", strict({ title: LabelSchema.nullable().optional() }), "title:"],
      ["liste", strict({ titles: z.array(LabelSchema).max(100) }), "titles[]:"],
      ["union", strict({ title: z.union([RefSchema, LabelSchema]) }), "title|1:"],
      ["nøstet", strict({ a: strict({ title: LabelSchema }) }), "a.title:"],
      ["liste av objekter", strict({ rows: z.array(strict({ title: LabelSchema })).max(5) }), "rows[].title:"]
    ];
    for (const [label, schema, prefix] of placements) {
      const v = found(schema);
      expect(v.some((line) => line.startsWith(prefix) && line.includes(PROBE_NOTICE)), `${label}: ${v.join(" | ")}`).toBe(true);
      expect(v.every((line) => !line.includes("mangler")), `${label}: lengdetak og regex finnes (det er prøvene som feller): ${v.join(" | ")}`).toBe(true);
    }
  });

  it("LabelSchema godtar fritekst (setninger med mellomrom og ikke-ASCII-bokstaver): derfor er det prøvene, ikke lengden eller regexen, som feller den", () => {
    for (const label of ["fritekst med mellomrom", "to ord", "ikke-ASCII-bokstaver"]) {
      const probe = FREE_TEXT_PROBES.find(([l]) => l === label)?.[1] ?? "";
      expect(probe.length, label).toBeGreaterThan(0);
      expect(LabelSchema.safeParse(probe).success, label).toBe(true);
    }
    // De skjulte tegnene avvises av selve etiketten (herdet i L2): bare fritekstprøvene er det vakten feller den på.
    for (const label of ["myk bindestrek", "bare myk bindestrek", "variasjonsvelger", "tag-tegn", "fullbredde-@", "fullbredde-sifre"]) {
      const probe = FREE_TEXT_PROBES.find(([l]) => l === label)?.[1] ?? "";
      expect(probe.length, label).toBeGreaterThan(0);
      expect(LabelSchema.safeParse(probe).success, label).toBe(false);
    }
    const v = found(strict({ title: LabelSchema }));
    expect(v).toHaveLength(1);
    expect(v[0]).toBe(`title: ${PROBE_NOTICE}fritekst med mellomrom, to ord, ikke-ASCII-bokstaver]`);
  });
});

describe("strukturvakt: «begrenset tall» krever ENDELIGE grenser innenfor ±1e12", () => {
  const num = (schema: z.ZodNumber): z.ZodTypeAny => strict({ a: schema });

  it("uendelig, NaN og astronomiske grenser feller vakten; lovlige grenser (inkludert ±1e12) gjør det ikke", () => {
    const bad: Array<[string, z.ZodNumber]> = [
      ["max(Infinity)", z.number().min(0).max(Number.POSITIVE_INFINITY)],
      ["min(-Infinity)", z.number().min(Number.NEGATIVE_INFINITY).max(1)],
      ["begge uendelige", z.number().min(Number.NEGATIVE_INFINITY).max(Number.POSITIVE_INFINITY)],
      ["max(NaN)", z.number().min(0).max(Number.NaN)],
      ["min(NaN)", z.number().min(Number.NaN).max(1)],
      ["max(1e308)", z.number().min(0).max(1e308)],
      ["min(-1e308)", z.number().min(-1e308).max(0)],
      ["max over taket (1e12 + 1)", z.number().min(0).max(1e12 + 1e5)],
      ["min under taket (-1e12 - 1)", z.number().min(-1e12 - 1e5).max(0)],
      ["en uendelig ekstra grense", z.number().min(0).max(1).max(Number.POSITIVE_INFINITY)],
      ["en uendelig ekstra min", z.number().min(Number.NEGATIVE_INFINITY).min(0).max(1)],
      ["kun min", z.number().min(0)],
      ["kun max", z.number().max(1)],
      ["uten grenser", z.number()],
      ["kun int", z.number().int()]
    ];
    for (const [label, schema] of bad) {
      const v = found(num(schema));
      expect(v.length, `${label}: ${v.join(" | ")}`).toBe(1);
      expect(v[0], label).toMatch(/^a: (?:tallet mangler min og max|tallets grenser må være endelige og innenfor ±1000000000000)$/);
    }
    for (const [label, schema] of [
      ["0..1", z.number().min(0).max(1)],
      ["±1e12", z.number().min(-1e12).max(1e12)],
      ["heltall 0..1e9", z.number().int().min(0).max(1_000_000_000)],
      ["negativ", z.number().min(-5).max(-1)],
      ["to endelige", z.number().min(0).min(1).max(5).max(9)]
    ] as Array<[string, z.ZodNumber]>) expect(found(num(schema)), label).toEqual([]);
  });

  it("håndlagde _def-verdier som ikke er tall (streng, null, undefined) feller også: grensene leses aldri løst (en tallstreng er ingen grense)", () => {
    const fake = (def: Record<string, unknown>): z.ZodTypeAny => ({ _def: def, safeParse: () => ({ success: false }) }) as unknown as z.ZodTypeAny;
    const numberDef = (min: unknown, max: unknown): z.ZodTypeAny => fake({ typeName: "ZodNumber", checks: [{ kind: "min", value: min }, { kind: "max", value: max }] });
    const bounded = `(rot): tallets grenser må være endelige og innenfor ±${MAX_LEAF_NUMBER}`;
    expect(found(numberDef(0, 1))).toEqual([]);
    expect(found(numberDef("0", 1))).toEqual([bounded]);
    expect(found(numberDef(0, "1"))).toEqual([bounded]);
    expect(found(numberDef(null, 1))).toEqual([bounded]);
    expect(found(numberDef(0, undefined))).toEqual([bounded]);
    const stringDef = (max: unknown): z.ZodTypeAny => fake({ typeName: "ZodString", checks: [{ kind: "max", value: max }, { kind: "regex", value: /^[a-z]+$/ }] });
    expect(found(stringDef(5))).toEqual([]);
    for (const bad of ["5", null, undefined, {}]) expect(found(stringDef(bad)), String(bad)).toEqual([`(rot): strengen mangler et lengdetak på høyst ${MAX_LEAF_STRING}`]);
    const arrayDef = (maxLength: unknown): z.ZodTypeAny => fake({ typeName: "ZodArray", maxLength, type: REGEXED });
    expect(found(arrayDef({ value: 5 }))).toEqual([]);
    for (const bad of [{ value: "5" }, { value: null }, {}, null, undefined]) expect(found(arrayDef(bad)), JSON.stringify(bad)).toEqual([`(rot): listen mangler et tak på høyst ${MAX_LEAF_ARRAY} elementer`]);
  });

  it("feilmeldingen skiller «mangler» fra «ikke endelig», og begge navngir feltet", () => {
    expect(found(num(z.number()))).toEqual(["a: tallet mangler min og max"]);
    expect(found(num(z.number().min(0).max(Number.POSITIVE_INFINITY)))).toEqual([`a: tallets grenser må være endelige og innenfor ±${MAX_LEAF_NUMBER}`]);
  });

  it("strengtak og listetak må også være endelige tall innenfor taket (NaN og Infinity slipper ikke gjennom)", () => {
    const shaped = (max: number): z.ZodTypeAny => strict({ a: z.string().max(max).regex(/^[a-z]+$/) });
    for (const max of [Number.NaN, Number.POSITIVE_INFINITY, 141, 5000]) expect(found(shaped(max)).some((v) => v.startsWith("a: strengen mangler et lengdetak")), `streng max ${max}`).toBe(true);
    for (const max of [1, 140]) expect(found(shaped(max)), `streng max ${max}`).toEqual([]);
    const listed = (max: number): z.ZodTypeAny => strict({ a: z.array(REGEXED).max(max) });
    for (const max of [Number.NaN, Number.POSITIVE_INFINITY, 101, 5000]) expect(found(listed(max)).some((v) => v.startsWith("a: listen mangler et tak")), `liste max ${max}`).toBe(true);
    for (const max of [1, 100]) expect(found(listed(max)), `liste max ${max}`).toEqual([]);
  });
});

describe("strukturvakt: union-, catchall-, effekt- og ukjente grener har hver sin selvtest (SW06, SW08, SW09)", () => {
  it("union: et ubegrenset eller fritekst-alternativ feller, med alternativets indeks i stien; lovlige alternativer og tomme unioner håndteres", () => {
    for (const [label, schema, prefix] of [
      ["ubegrenset streng", strict({ a: z.union([REGEXED, z.string()]) }), "a|1:"],
      ["ubegrenset tall", strict({ a: z.union([REGEXED, z.number()]) }), "a|1:"],
      ["første alternativ", strict({ a: z.union([z.string(), REGEXED]) }), "a|0:"],
      ["ukjent type", strict({ a: z.union([REGEXED, z.any()]) }), "a|1:"],
      ["nøstet union", strict({ a: z.union([REGEXED, z.union([REGEXED, z.string()])]) }), "a|1|1:"],
      ["union i liste", strict({ a: z.array(z.union([REGEXED, z.string()])).max(3) }), "a[]|1:"],
      ["objekt uten strict", strict({ a: z.union([REGEXED, z.object({ b: REGEXED })]) }), "a|1:"]
    ] as Array<[string, z.ZodTypeAny, string]>) {
      const v = found(schema);
      expect(v.some((line) => line.startsWith(prefix)), `${label}: ${v.join(" | ")}`).toBe(true);
    }
    expect(found(strict({ a: z.union([REGEXED, z.enum(["x", "y"]), z.literal("z")]) }))).toEqual([]);
    expect(found(strict({ a: z.union([z.enum(["x"]), z.enum(["y"])]) }))).toEqual([]);
    expect(found(strict({ a: z.union([] as unknown as [z.ZodTypeAny, z.ZodTypeAny]) }))).toEqual(["a: union uten alternativer"]);
  });

  it("catchall: et objekt som er strict ELLER passthrough og likevel har en catchall (ikke bare «strip + catchall») feller, også nøstet", () => {
    const cases: Array<[string, z.ZodTypeAny, string]> = [
      ["strict + catchall(string)", z.object({ a: REGEXED }).strict().catchall(z.string()), "(rot): catchall er ikke tillatt"],
      ["passthrough + catchall(string)", z.object({ a: REGEXED }).passthrough().catchall(z.string()), "(rot): catchall er ikke tillatt"],
      ["nøstet strict + catchall", strict({ a: z.object({ b: REGEXED }).strict().catchall(z.string()) }), "a: catchall er ikke tillatt"],
      ["catchall(any)", z.object({ a: REGEXED }).strict().catchall(z.any()), "(rot): catchall er ikke tillatt"],
      ["catchall(lovlig regex-streng)", z.object({ a: REGEXED }).strict().catchall(REGEXED), "(rot): catchall er ikke tillatt"]
    ];
    for (const [label, schema, line] of cases) expect(found(schema), label).toContain(line);
    // Strip + catchall gir i tillegg «verken strict eller passthrough»; en ren strict uten catchall er lovlig (catchall(never) er «ingen catchall»).
    expect(found(z.object({ a: REGEXED }).catchall(z.string()))).toEqual(["(rot): objektet har verken strict eller passthrough", "(rot): catchall er ikke tillatt"]);
    expect(found(z.object({ a: REGEXED }).strict())).toEqual([]);
    expect(found(z.object({ a: REGEXED }).strict().catchall(z.never()))).toEqual([]);
  });

  it("effekt, valgfri og nullable går gjennom til bladet; prøvene kjøres mot det YTTERSTE skjemaet, så en refine som snevrer inn et bredt blad er lovlig", () => {
    // En bar streng gir tre funn: ingen lengdetak, ingen regex/dato-form, og den godtar prøvene.
    expect(found(strict({ a: z.string().refine(() => true) }))).toHaveLength(3);
    expect(found(strict({ a: z.string().optional() }))).toHaveLength(3);
    expect(found(strict({ a: z.string().nullable() }))).toHaveLength(3);
    expect(found(strict({ a: z.string().optional().nullable() }))).toHaveLength(3);
    // Inneren (regex punktum-stjerne) godtar prøvene, men den ytre refine avviser dem alle: ingen funn. Uten ytterskjemaet ville bladet blitt felt.
    const narrowed = z.string().max(40).regex(/.*/).refine((value) => /^[a-z]+$/.test(value));
    expect(narrowed.safeParse(FREE_TEXT_PROBES[0]?.[1]).success).toBe(false);
    expect(found(strict({ a: narrowed }))).toEqual([]);
    expect(found(strict({ a: narrowed.optional() }))).toEqual([]);
    expect(found(strict({ a: z.array(narrowed).max(3) }))).toEqual([]);
    // Innsnevringen kan sitte UTENFOR valgfri/nullable (effekt -> valgfri -> streng): ytterskjemaet følger med gjennom hvert lag.
    const wide = z.string().max(40).regex(/.*/);
    const onlyLower = (value: string | null | undefined): boolean => value === undefined || value === null || /^[a-z]+$/.test(value);
    expect(found(strict({ a: wide.optional().refine(onlyLower) }))).toEqual([]);
    expect(found(strict({ a: wide.nullable().refine(onlyLower) }))).toEqual([]);
    expect(found(strict({ a: wide.nullable().optional().refine(onlyLower) }))).toEqual([]);
    // ...mens uten innsnevring feller de samme pakkingene bladet.
    for (const [label, schema] of [["valgfri", wide.optional()], ["nullable", wide.nullable()], ["begge", wide.nullable().optional()]] as Array<[string, z.ZodTypeAny]>) {
      const v = found(strict({ a: schema }));
      expect(v, label).toHaveLength(1);
      expect(v[0], label).toContain(PROBE_NOTICE);
    }
    // En refine som kaster på prøvene regnes som at skjemaet godtar dem (fail closed).
    const throwing = z.string().max(40).regex(/.*/).superRefine(() => { throw new Error("boom"); });
    const v = found(strict({ a: throwing }));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("(skjemaet kastet)");
  });

  it("ukjente skjematyper er alltid et funn (aldri en stille godkjenning)", () => {
    const unknownTypes: Array<[string, () => z.ZodTypeAny]> = [
      ["record", () => z.record(REGEXED)],
      ["any", () => z.any()],
      ["unknown", () => z.unknown()],
      ["date", () => z.date()],
      ["bigint", () => z.bigint()],
      ["null", () => z.null()],
      ["undefined", () => z.undefined()],
      ["tuple", () => z.tuple([REGEXED])],
      ["map", () => z.map(REGEXED, REGEXED)],
      ["set", () => z.set(REGEXED)],
      ["intersection", () => z.intersection(strict({ b: REGEXED }), strict({ c: REGEXED }))],
      ["discriminatedUnion", () => z.discriminatedUnion("k", [z.object({ k: z.literal("x") }).strict(), z.object({ k: z.literal("y") }).strict()])],
      ["default", () => REGEXED.default("x")],
      ["brand", () => REGEXED.brand("B")],
      ["readonly", () => REGEXED.readonly()],
      ["catch", () => REGEXED.catch("x")],
      ["pipeline", () => z.string().max(10).regex(/^[a-z]+$/).pipe(z.string())],
      ["lazy", () => z.lazy(() => REGEXED)],
      ["nativeEnum", () => z.nativeEnum({ A: "a" } as const)],
      ["promise", () => z.promise(REGEXED)],
      ["function", () => z.function()],
      ["nan", () => z.nan()],
      ["symbol", () => z.symbol()],
      ["void", () => z.void()],
      ["never", () => z.never()]
    ];
    for (const [label, build] of unknownTypes) {
      const v = found(strict({ a: build() }));
      expect(v.length, label).toBeGreaterThan(0);
      expect(v.some((line) => line.startsWith("a:")), `${label}: ${v.join(" | ")}`).toBe(true);
    }
    // Navnet på typen er med i meldingen.
    expect(found(strict({ a: z.date() }))).toEqual(["a: skjematypen ZodDate er ikke tillatt (kan bære ubegrenset innhold)"]);
  });

  it("objektregler: strip uten strict/passthrough, passthrough bare på toppnivået, effekt rundt rot-objektet, og objekt uten innhold er ikke et funn", () => {
    expect(found(z.object({ a: REGEXED }))).toEqual(["(rot): objektet har verken strict eller passthrough"]);
    expect(found(z.object({ a: REGEXED }).passthrough())).toEqual([]);
    expect(found(z.object({ a: REGEXED }).passthrough().superRefine(() => undefined))).toEqual([]);
    expect(found(strict({ a: z.object({ b: REGEXED }).passthrough() }))).toEqual(["a: passthrough er kun tillatt på toppnivået"]);
    expect(found(strict({ a: strict({ b: strict({ c: REGEXED }) }) }))).toEqual([]);
    expect(found(strict({ a: strict({ b: z.string() }) }))).toHaveLength(3);
    expect(found(strict({}))).toEqual([]);
  });
});
