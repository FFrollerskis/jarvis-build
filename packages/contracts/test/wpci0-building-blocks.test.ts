import { describe, expect, it } from "vitest";
import { CORRELATION_COMPONENT_ID_FORMAT } from "../src/correlation.ts";
import { EVENT_PAYLOAD_SEMVER_FORMAT } from "../src/event-types.ts";
import { ERROR_CODE_FORMAT } from "../src/error-codes.ts";
import { MemorySpaceSchema } from "../src/identity.ts";
import {
  CI_CODE_FORMAT,
  CI_LABEL_MAX_LENGTH,
  CI_OUTCOME_STATES,
  CI_REF_FORMAT,
  CI_REF_MAX_LENGTH,
  CI_RISK_CLASSES,
  CI_SEMVER_FORMAT,
  CodeSchema,
  IsoTimeSchema,
  LabelSchema,
  OutcomeStateSchema,
  RefSchema,
  RiskClassSchema,
  ScopeRefSchema,
  labelProblem,
  refProblem
} from "../src/learning-events.ts";

/**
 * WP-CI0 K3: byggeklossene til konsument-minimum-kontraktene. Ingen felt kan bære rå innhold: kun refs, enum, tall, ISO-tid, koder og korte etiketter.
 * Fixturer med hemmeligheter, e-post, telefon og URL-er bygges SAMMENSATT ved kjøring (aldri som literaler i filen).
 */
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown): boolean => schema.safeParse(value).success;
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

/** Sammensatte verdier som ligner det en feilaktig produsent kan legge i et felt. Ingenting av dette står som literal i filen. */
const AT = cp(0x40);
const SLASH = cp(0x2f);
const PLUS = cp(0x2b);
const EMAIL = ["navn", AT, "eksempel", ".invalid"].join("");
const URL_FULL = ["https", ":", SLASH, SLASH, "eksempel.invalid", SLASH, "sti"].join("");
const PHONE_PLUS = [PLUS, "47", "00000000"].join("");
const PHONE_DIGITS = ["0000", "0000"].join("");
const GITHUB_STYLE = ["gh", "p_", "A".repeat(36)].join("");
const BEARER = ["Bearer", " ", "x".repeat(24)].join("");
const KEY_VALUE = ["api_", "key", "=", "Z".repeat(20)].join("");
const PEM_HEAD = ["-----", "BEGIN ", "PRIVATE ", "KEY", "-----"].join("");
const JWT_LIKE = ["ey", "J", "a".repeat(10), ".", "ey", "J", "b".repeat(10), ".", "c".repeat(10)].join("");

describe("RefSchema: opak ref i ID-alfabetet (maks 120), aldri URL/e-post/telefon/fritekst", () => {
  it("godtar ID-formede refs: UUID, kind:id, hash, trace-ID", () => {
    for (const good of ["a", "task-1", "tool_execution:3f2b8f2e-aaaa-bbbb-cccc-1234567890ab", "experience:abc.def_ghi-1", "3f2b8f2e-1234-4aaa-8bbb-0123456789ab", "a".repeat(64), "0af7651916cd43dd8448eb211c80319c"]) {
      expect(ok(RefSchema, good), good).toBe(true);
      expect(refProblem(good), good).toBeNull();
    }
  });

  it("grensen er 120 tegn: 120 godtas, 121 avvises, tom streng avvises", () => {
    expect(CI_REF_MAX_LENGTH).toBe(120);
    expect(ok(RefSchema, "a".repeat(120))).toBe(true);
    expect(ok(RefSchema, "a".repeat(121))).toBe(false);
    expect(refProblem("a".repeat(121))).toBe("length");
    expect(ok(RefSchema, "")).toBe(false);
  });

  it("avviser e-post, URL, telefon, mellomrom og fritekst (hver for seg, med stabil årsakskode)", () => {
    const rejected: Array<[string, string]> = [
      [EMAIL, "alphabet"],
      [URL_FULL, "alphabet"],
      [PHONE_PLUS, "alphabet"],
      ["ring meg senere", "alphabet"],
      ["linje1\nlinje2", "alphabet"],
      ["tab\tsep", "alphabet"],
      ["a b", "alphabet"],
      [["http", ":", "eksempel.invalid"].join(""), "url_scheme"],
      [["HTTPS", ":", "eksempel.invalid"].join(""), "url_scheme"],
      [["mailto", ":", "x.invalid"].join(""), "url_scheme"],
      [["tel", ":", "00000000"].join(""), "url_scheme"],
      [["javascript", ":", "x"].join(""), "url_scheme"],
      [["www", ".", "eksempel.invalid"].join(""), "url_scheme"],
      [PHONE_DIGITS, "numeric_only"],
      ["0000000", "numeric_only"],
      ["2026-12-03", "numeric_only"],
      ["192.168.0.1", "numeric_only"]
    ];
    for (const [value, reason] of rejected) {
      expect(ok(RefSchema, value), JSON.stringify(value)).toBe(false);
      expect(refProblem(value), JSON.stringify(value)).toBe(reason);
    }
  });

  it("hemmelighetsformede verdier med tegn utenfor alfabetet avvises (Bearer, nøkkel=verdi, PEM, lange blobber)", () => {
    for (const bad of [BEARER, KEY_VALUE, PEM_HEAD, ["Zm9v", "YmFy", "+", "/", "=="].join(""), "x".repeat(100) + SLASH, "a=b"]) expect(ok(RefSchema, bad), bad.slice(0, 12)).toBe(false);
  });

  it("KJENT GRENSE (ærlig): et token innenfor ID-alfabetet (ghp_-form, JWT-form) er form-gyldig; skanneren i skrivestien, ikke kontrakten, avviser det", () => {
    // Kontrakten begrenser FORM (alfabet, lengde, ingen URL/e-post/telefon). Hemmelighetsdeteksjon er `scanStructuredForSecrets` (SEC2) i skrivestien: se wpci0-secret-sink.test.ts i modules/core.
    expect(ok(RefSchema, GITHUB_STYLE)).toBe(true);
    expect(ok(RefSchema, JWT_LIKE)).toBe(true);
  });

  it("rene tall uten bokstav avvises (kan være telefonnummer), men et prefiks gjør dem til en gyldig ref; UUID med bare sifre unntas", () => {
    expect(ok(RefSchema, "task:12345678")).toBe(true);
    expect(ok(RefSchema, "12345")).toBe(true);
    expect(ok(RefSchema, "12345678")).toBe(false);
    expect(ok(RefSchema, "12345678-1234-1234-1234-123456789012")).toBe(true);
  });

  it("må starte med en bokstav eller et siffer (ingen ledende skilletegn)", () => {
    for (const bad of [".x", "-x", "_x", ":x"]) expect(ok(RefSchema, bad), bad).toBe(false);
    expect(CI_REF_FORMAT.test("x.-_:")).toBe(true);
  });

  it("ikke-strenger avvises uten å kaste", () => {
    for (const bad of [null, undefined, 1, true, {}, [], Symbol("x")]) expect(ok(RefSchema, bad)).toBe(false);
    expect(refProblem(undefined as unknown as string)).toBe("not_a_string");
  });
});

describe("LabelSchema: kort etikett (maks 120, ingen kontrolltegn, ingen URL/e-post/lang sifferrekke)", () => {
  it("godtar korte, lesbare etiketter med mellomrom og norske tegn", () => {
    for (const good of ["Fakturaoppfølging", "Møte med leverandør", "Q3 plan", "a"]) expect(ok(LabelSchema, good), good).toBe(true);
    expect(CI_LABEL_MAX_LENGTH).toBe(120);
    expect(ok(LabelSchema, "å".repeat(120))).toBe(true);
    expect(ok(LabelSchema, "å".repeat(121))).toBe(false);
    expect(ok(LabelSchema, "")).toBe(false);
  });

  it("avviser kontrolltegn (C0, DEL, C1), linjeskift, null-bredde- og retningstegn", () => {
    const bad = [0x00, 0x01, 0x08, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x80, 0x9f, 0x200b, 0x200e, 0x202e, 0x2028, 0x2029, 0x2066, 0x2069, 0xfeff, 0x2060];
    for (const code of bad) {
      expect(ok(LabelSchema, `ab${cp(code)}cd`), `U+${code.toString(16)}`).toBe(false);
      expect(labelProblem(`ab${cp(code)}cd`), `U+${code.toString(16)}`).toBe("control_or_format_char");
    }
  });

  it("avviser e-post, URL og lange sifferrekker (telefonlignende) også i en etikett", () => {
    expect(labelProblem(EMAIL)).toBe("email_shape");
    expect(labelProblem(`se ${URL_FULL}`)).toBe("url_shape");
    expect(labelProblem(`ring ${PHONE_DIGITS}`)).toBe("long_digit_run");
    expect(labelProblem(`ring ${["47", "000", "00", "000"].join(" ")}`)).toBe("long_digit_run");
    expect(labelProblem("kode 123456")).toBeNull();
    expect(labelProblem("x".repeat(121))).toBe("length");
  });
});

describe("CodeSchema: snake_case-kode (maks 64), ikke fritekst", () => {
  it("godtar koder og avviser alt annet", () => {
    for (const good of ["a", "below_threshold", "p95_latency_ms", "x1_y2"]) expect(ok(CodeSchema, good), good).toBe(true);
    for (const bad of ["", "A", "1a", "a-b", "a b", "a.b", "a".repeat(65), EMAIL, URL_FULL, "_a", "a\n"]) expect(ok(CodeSchema, bad), JSON.stringify(bad)).toBe(false);
    expect(CI_CODE_FORMAT.test("a".repeat(64))).toBe(true);
    expect(CI_CODE_FORMAT.test("a".repeat(65))).toBe(false);
  });
});

describe("ScopeRefSchema: {tenant_id, memory_space_id?}, strengt", () => {
  it("godtar tenant alene og tenant + minneområde", () => {
    expect(ok(ScopeRefSchema, { tenant_id: "tenant-1" })).toBe(true);
    for (const space of MemorySpaceSchema.options) expect(ok(ScopeRefSchema, { tenant_id: "tenant-1", memory_space_id: space }), space).toBe(true);
  });

  it("avviser manglende tenant, ukjent minneområde, ekstra felt (person, navn, e-post) og for lange ID-er", () => {
    expect(ok(ScopeRefSchema, {})).toBe(false);
    expect(ok(ScopeRefSchema, { memory_space_id: "personal" })).toBe(false);
    expect(ok(ScopeRefSchema, { tenant_id: "t", memory_space_id: "global" })).toBe(false);
    expect(ok(ScopeRefSchema, { tenant_id: "t", memory_space_id: "PERSONAL" })).toBe(false);
    for (const extra of ["person_id", "name", "email", "org_id", "space", "note"]) expect(ok(ScopeRefSchema, { tenant_id: "t", [extra]: "x" }), extra).toBe(false);
    expect(ok(ScopeRefSchema, { tenant_id: "t".repeat(128) })).toBe(true);
    expect(ok(ScopeRefSchema, { tenant_id: "t".repeat(129) })).toBe(false);
    expect(ok(ScopeRefSchema, { tenant_id: EMAIL })).toBe(false);
    expect(ok(ScopeRefSchema, { tenant_id: "a b" })).toBe(false);
    expect(ok(ScopeRefSchema, { tenant_id: "" })).toBe(false);
  });

  it("minneområdene er akkurat identitetskontraktens (ingen egen kopi som kan drive)", () => {
    expect(ScopeRefSchema.shape.memory_space_id.unwrap()).toBe(MemorySpaceSchema);
  });
});

describe("OutcomeStateSchema og RiskClassSchema", () => {
  it("utfall: SUCCESS, FAILED, PARTIAL, UNKNOWN og ABORTED (eget, aldri slått sammen med FAILED/UNKNOWN)", () => {
    expect([...CI_OUTCOME_STATES]).toEqual(["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"]);
    for (const s of CI_OUTCOME_STATES) expect(ok(OutcomeStateSchema, s), s).toBe(true);
    for (const bad of ["success", "Unknown", "OK", "DONE", "", null, 0, "FAILED "]) expect(ok(OutcomeStateSchema, bad), String(bad)).toBe(false);
  });

  it("risikoklasse A-D og ingenting annet", () => {
    expect([...CI_RISK_CLASSES]).toEqual(["A", "B", "C", "D"]);
    for (const bad of ["E", "a", "AB", "", "none", null]) expect(ok(RiskClassSchema, bad), String(bad)).toBe(false);
  });
});

describe("IsoTimeSchema og semver", () => {
  it("ISO-tid i UTC med Z; ikke forskyvning, dato alene eller tull", () => {
    for (const good of ["2026-12-03T10:00:00Z", "2026-12-03T10:00:00.123Z", "2024-02-29T00:00:00Z"]) expect(ok(IsoTimeSchema, good), good).toBe(true);
    for (const bad of ["2026-12-03", "2026-12-03T10:00:00+01:00", "2026-13-03T10:00:00Z", "2026-02-30T10:00:00Z", "ikke tid", "", "2026-12-03T10:00:00", "0000-01-01T00:00:00Z", `2026-12-03T10:00:00Z${" ".repeat(40)}`]) expect(ok(IsoTimeSchema, bad), bad.slice(0, 30)).toBe(false);
  });

  it("formatene er identiske med programindeksens/DX-kontraktenes (ingen drift): semver, komponent-id, feilkode", () => {
    expect(CI_SEMVER_FORMAT.source).toBe(EVENT_PAYLOAD_SEMVER_FORMAT.source);
    expect(CORRELATION_COMPONENT_ID_FORMAT.test("ci.experience-ledger")).toBe(true);
    expect(ERROR_CODE_FORMAT.test("LEARNING_EVAL.EXAMPLE")).toBe(true);
  });
});
