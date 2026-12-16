import { describe, expect, it } from "vitest";
import { OBJECT_KEY_MAX_LENGTH, OBJECT_KEY_MAX_SEGMENTS, OBJECT_SEGMENT_MAX_LENGTH, ObjectKeyError, ObjectKeyPolicy, type ObjectKeyErrorCode } from "@jarvis/core";

/**
 * WP-MC8b DA3: objektnøkkel-policyen. Alle mutantklasser fra byggeordren (traversering, tom org, store/små bokstaver, Unicode) har en egen test her;
 * `build`/`parse` er hverandres inverse, og ingen nøkkel finnes uten org-prefiks.
 */
const policy = new ObjectKeyPolicy();
const cp = (...points: number[]): string => String.fromCodePoint(...points);
const code = (fn: () => unknown): ObjectKeyErrorCode | "no_error" => {
  try {
    fn();
    return "no_error";
  } catch (err) {
    if (err instanceof ObjectKeyError) return err.code;
    throw err;
  }
};
const ORG = "org-a";
const build = (path: string | readonly string[], overrides: Partial<{ org_id: string; data_class: string }> = {}): string => policy.build({ org_id: ORG, data_class: "vision_snapshot", path, ...overrides });

describe("build: kanonisk form og round-trip", () => {
  it("lager org/<org>/<dataklasse>/<segmenter> og parse gir delene tilbake (build(parse(k)) === k)", () => {
    const key = build("snap/2026/abc-1.bin");
    expect(key).toBe("org/org-a/vision_snapshot/snap/2026/abc-1.bin");
    expect(policy.parse(key)).toEqual({ org_id: ORG, data_class: "vision_snapshot", segments: ["snap", "2026", "abc-1.bin"] });
    expect(build(policy.parse(key).segments)).toBe(key);
  });

  it("segmentlisten og den /-skilte strengen gir samme nøkkel", () => {
    expect(build(["a", "b"])).toBe(build("a/b"));
  });

  it("det finnes ingen måte å lage en nøkkel uten org-prefiks: alt starter med org/<org>/", () => {
    for (const path of ["x", "x/y", "a.b.c", "_a_", "0", "z9-9"]) expect(build(path).startsWith(`org/${ORG}/vision_snapshot/`)).toBe(true);
    expect(code(() => policy.parse("vision_snapshot/abc"))).toBe("key_wrong_root");
    expect(code(() => policy.parse("snapshots/abcd/vis-snap-1"))).toBe("key_wrong_root");
  });
});

describe("avvisning: traversering og absolutte stier", () => {
  // NØYAKTIG avvisningskode per form (ikke bare «avvist»): en svekket sjekk som lar en traverseringsform falle gjennom til en annen regel er en synlig endring.
  // Prosentkodede former har ingen egen tolkning: `%` er ikke i hvitelisten, så de avvises som `segment_invalid` (ingen dekoding å glemme).
  const traversal: Array<[string, ObjectKeyErrorCode]> = [
    ["..", "segment_traversal"], [".", "segment_traversal"], ["...", "segment_traversal"], ["a/../b", "segment_traversal"], ["../a", "segment_traversal"], ["a/..", "segment_traversal"],
    ["a/./b", "segment_traversal"], ["a..b", "segment_traversal"], ["..a", "segment_traversal"], ["a/..b/c", "segment_traversal"], ["..%2f", "segment_traversal"],
    ["%2e%2e", "segment_invalid"], ["%2E%2E/a", "segment_invalid"], ["a/%2e%2e/b", "segment_invalid"]
  ];
  it.each(traversal)("avviser %s med %s", (path, expected) => {
    expect(code(() => build(path)), path).toBe(expected);
  });

  it("absolutte stier, tomme segmenter, ledende/avsluttende skråstrek, backslash og stasjonsbokstaver avvises", () => {
    for (const path of ["/etc/passwd", "a//b", "a/b/", "/", "", "a\\b", "..\\a", "C:/x", "c:", "a/b\\..\\c", "~root/a", "~"]) {
      expect(code(() => build(path)), JSON.stringify(path)).not.toBe("no_error");
    }
    expect(code(() => build(""))).toBe("path_required");
    expect(code(() => build([]))).toBe("path_required");
  });

  it("tomme segmenter har sin egen kode (segment_empty, ikke segment_invalid): ledende, doble og avsluttende skråstrek og et tomt listeledd", () => {
    for (const path of ["/etc/passwd", "a//b", "a/b/", "/"]) expect(code(() => build(path)), JSON.stringify(path)).toBe("segment_empty");
    expect(code(() => build(["a", ""]))).toBe("segment_empty");
    expect(code(() => build(["", "a"]))).toBe("segment_empty");
  });

  it("parse avviser ikke-kanoniske og feilrotede nøkler", () => {
    const bad = ["org/org-a/vision_snapshot/x/", "org/org-a/vision_snapshot//x", "org/org-a/vision_snapshot/../x", "/org/org-a/vision_snapshot/x", "Org/org-a/vision_snapshot/x", "orgs/org-a/vision_snapshot/x", "org", "org/org-a", "org/org-a/vision_snapshot", ""];
    for (const key of bad) expect(code(() => policy.parse(key)), JSON.stringify(key)).not.toBe("no_error");
    expect(code(() => policy.parse(undefined))).toBe("key_not_string");
    expect(code(() => policy.parse(42))).toBe("key_not_string");
    expect(code(() => policy.parse(null))).toBe("key_not_string");
  });
});

describe("avvisning: tom/ugyldig org og dataklasse", () => {
  it("tom org, store bokstaver, for kort/lang org, skråstrek og punktum i org avvises (aldri foldet til små bokstaver)", () => {
    for (const org of ["", "Org-A", "ORG-A", "o", "x".repeat(65), "org/a", "org-a/..", "org.a", "org a", `${ORG}\n`, "-org", "_org"]) {
      expect(code(() => build("x", { org_id: org })), JSON.stringify(org)).toBe("org_invalid");
    }
    expect(code(() => build("x", { org_id: undefined as unknown as string }))).toBe("org_invalid");
    expect(code(() => build("x", { org_id: 5 as unknown as string }))).toBe("org_invalid");
  });

  it("dataklasse: tom, store bokstaver, skråstrek, tall først, for lang avvises", () => {
    for (const cls of ["", "Vision", "vision/snapshot", "1abc", "a-b", "a b", "x".repeat(49), ".."]) {
      expect(code(() => build("x", { data_class: cls })), JSON.stringify(cls)).toBe("data_class_invalid");
    }
  });

  it("en lukket dataklasseliste avviser alt utenfor listen", () => {
    const closed = new ObjectKeyPolicy({ allowedDataClasses: ["vision_snapshot"] });
    expect(() => closed.build({ org_id: ORG, data_class: "vision_snapshot", path: "x" })).not.toThrow();
    expect(code(() => closed.build({ org_id: ORG, data_class: "export_bundle", path: "x" }))).toBe("data_class_not_allowed");
    expect(code(() => closed.parse("org/org-a/export_bundle/x"))).toBe("data_class_not_allowed");
  });
});

describe("avvisning: store/små bokstaver, Unicode og kontrolltegn", () => {
  it("store bokstaver i segmenter avvises (ingen case-folding: to nøkler som kun skiller seg i store/små ville kollidert på et case-insensitivt lager)", () => {
    for (const path of ["A", "Abc", "a/B", "FILE.BIN"]) expect(code(() => build(path)), path).toBe("segment_invalid");
  });

  it("Unicode-triks avvises: heltallsprikk, to-prikk-leder, RTL-overstyring, nullbredde, kombinerende tegn, ligatur, kyrillisk a, emoji, myk bindestrek, BOM, NFC/NFD", () => {
    const tricks: Record<string, string> = {
      fullwidth_dots: `${cp(0xff0e)}${cp(0xff0e)}`,
      fullwidth_slash: `a${cp(0xff0f)}b`,
      two_dot_leader: cp(0x2025),
      ellipsis: cp(0x2026),
      rtl_override: `abc${cp(0x202e)}gnp.exe`,
      zero_width_space: `a${cp(0x200b)}b`,
      zero_width_joiner: `a${cp(0x200d)}b`,
      combining_acute: `e${cp(0x0301)}`,
      precomposed_e: cp(0x00e9),
      ligature_fi: cp(0xfb01),
      cyrillic_a: cp(0x0430),
      emoji: cp(0x1f600),
      soft_hyphen: `a${cp(0x00ad)}b`,
      bom: `${cp(0xfeff)}abc`,
      nbsp: `a${cp(0x00a0)}b`,
      line_separator: `a${cp(0x2028)}b`,
      overlong_slash_lookalike: `a${cp(0x2215)}b`,
      kelvin_sign: cp(0x212a),
      fraction_slash: cp(0x2044),
      lone_high_surrogate: cp(0xd800)
    };
    for (const [name, value] of Object.entries(tricks)) {
      expect(code(() => build(value)), name).toBe("segment_invalid");
      expect(code(() => build("ok", { org_id: `${ORG}${value}` })), `org+${name}`).toBe("org_invalid");
    }
  });

  it("kontrolltegn, NUL, linjeskift, tabulator, mellomrom, %, : og ; avvises i segmenter", () => {
    for (const ch of [cp(0), cp(1), cp(0x1f), cp(0x7f), cp(0x85), "\n", "\r", "\t", " ", "%", ":", ";", "?", "#", "*", "\"", "'", "|", "<", ">", "$", "`", "&", "=", "+", "@", "!", "(", ")"]) {
      expect(code(() => build(`a${ch}b`)), `U+${ch.codePointAt(0)?.toString(16)}`).toBe("segment_invalid");
    }
  });

  it("segmenter som starter/slutter med punktum avvises (skjulte filer, avkortede etterfølgende punktum), men punktum inni er greit", () => {
    expect(code(() => build(".hidden"))).toBe("segment_invalid");
    expect(code(() => build("trailing."))).toBe("segment_invalid");
    expect(() => build("file.v2.bin")).not.toThrow();
    expect(() => build("a-b_c.d")).not.toThrow();
  });
});

describe("lengdegrenser", () => {
  it("segment på nøyaktig grensen er OK, ett tegn over avvises", () => {
    expect(() => build("a".repeat(OBJECT_SEGMENT_MAX_LENGTH))).not.toThrow();
    expect(code(() => build("a".repeat(OBJECT_SEGMENT_MAX_LENGTH + 1)))).toBe("segment_too_long");
  });

  it("hele nøkkelen over grensen avvises (både build og parse)", () => {
    const segs = Array.from({ length: 5 }, () => "a".repeat(OBJECT_SEGMENT_MAX_LENGTH));
    expect(code(() => build(segs))).toBe("key_too_long");
    expect(code(() => policy.parse(`org/${ORG}/vision_snapshot/${"a".repeat(OBJECT_KEY_MAX_LENGTH)}`))).toBe("key_too_long");
    const ok = build(Array.from({ length: 3 }, () => "a".repeat(OBJECT_SEGMENT_MAX_LENGTH)));
    expect(ok.length).toBeLessThanOrEqual(OBJECT_KEY_MAX_LENGTH);
  });

  it("for mange segmenter avvises", () => {
    const many = Array.from({ length: OBJECT_KEY_MAX_SEGMENTS }, (_, i) => `s${i}`);
    expect(code(() => build(many))).toBe("key_too_many_segments");
    expect(code(() => policy.parse(`org/${ORG}/vision_snapshot/${many.join("/")}`))).toBe("key_too_many_segments");
    expect(() => build(many.slice(0, OBJECT_KEY_MAX_SEGMENTS - 3))).not.toThrow();
  });

  it("nøkkellengden: NØYAKTIG grensen er OK for build, prefix og parse, og ett tegn over avvises som key_too_long", () => {
    // `org/org-a/vision_snapshot/` er 26 tegn; segmentene (hvert ≤ 100 tegn, 5 stk) fyller opp til nøyaktig ønsket total lengde
    const segmentsForKeyLength = (total: number): string[] => {
      const out: string[] = [];
      let remaining = total - `org/${ORG}/vision_snapshot/`.length;
      while (remaining > 0) {
        const take = Math.min(100, remaining);
        out.push("a".repeat(take));
        remaining -= take + 1; // + skilletegnet til neste segment
      }
      return out;
    };
    const at = segmentsForKeyLength(OBJECT_KEY_MAX_LENGTH);
    const over = segmentsForKeyLength(OBJECT_KEY_MAX_LENGTH + 1);
    const key = build(at);
    expect(key).toHaveLength(OBJECT_KEY_MAX_LENGTH);
    expect(policy.parse(key).segments).toEqual(at);
    expect(policy.prefix({ org_id: ORG, data_class: "vision_snapshot", path: at })).toHaveLength(OBJECT_KEY_MAX_LENGTH);
    expect(`org/${ORG}/vision_snapshot/${over.join("/")}`).toHaveLength(OBJECT_KEY_MAX_LENGTH + 1);
    expect(code(() => build(over))).toBe("key_too_long");
    expect(code(() => policy.prefix({ org_id: ORG, data_class: "vision_snapshot", path: over }))).toBe("key_too_long");
    expect(code(() => policy.parse(`org/${ORG}/vision_snapshot/${over.join("/")}`))).toBe("key_too_long");
  });

  it("segmentantall: 13 segmenter (16 deler med org/org-id/klasse) er grensen; 14, 15 og 16 avvises i build og prefix, og parse tar 16 deler men ikke 17", () => {
    const limit = OBJECT_KEY_MAX_SEGMENTS - 3;
    const segs = (count: number): string[] => Array.from({ length: count }, (_, i) => `s${i}`);
    const prefixOf = (count: number): string => policy.prefix({ org_id: ORG, data_class: "vision_snapshot", path: segs(count) });
    expect(() => build(segs(limit))).not.toThrow();
    expect(() => prefixOf(limit)).not.toThrow();
    for (const count of [limit + 1, limit + 2, limit + 3]) {
      expect(code(() => build(segs(count))), `build ${count}`).toBe("key_too_many_segments");
      expect(code(() => prefixOf(count)), `prefix ${count}`).toBe("key_too_many_segments");
    }
    const asKey = (count: number): string => `org/${ORG}/vision_snapshot/${segs(count).join("/")}`;
    expect(policy.parse(asKey(limit)).segments).toHaveLength(limit);
    expect(code(() => policy.parse(asKey(limit + 1)))).toBe("key_too_many_segments");
  });
});

describe("tenant-grensen: assertBelongsToOrg og assertUnderPrefix sammenligner SEGMENTER, aldri strengprefiks", () => {
  it("org/org-a er ikke prefiks for org/org-ab/...", () => {
    const keyAb = build("x", { org_id: "org-ab" });
    expect(code(() => policy.assertBelongsToOrg(keyAb, "org-a"))).toBe("org_mismatch");
    expect(code(() => policy.assertBelongsToOrg(build("x"), "org-a"))).toBe("no_error");
    expect(code(() => policy.assertBelongsToOrg(build("x"), "org-b"))).toBe("org_mismatch");
    expect(code(() => policy.assertBelongsToOrg("org-a/x/y/z", "org-a"))).toBe("key_wrong_root");
    expect(code(() => policy.assertBelongsToOrg(build("x"), ""))).toBe("org_invalid");
  });

  it("assertUnderPrefix: segmentvis (foo er ikke prefiks for foobar), samme org og dataklasse, og nøkkel = prefiks er tillatt", () => {
    const prefix = policy.prefix({ org_id: ORG, data_class: "vision_snapshot", path: "foo" });
    expect(prefix).toBe("org/org-a/vision_snapshot/foo");
    expect(code(() => policy.assertUnderPrefix(build("foo/bar"), prefix))).toBe("no_error");
    expect(code(() => policy.assertUnderPrefix(build("foo"), prefix))).toBe("no_error");
    expect(code(() => policy.assertUnderPrefix(build("foobar/x"), prefix))).toBe("prefix_mismatch");
    expect(code(() => policy.assertUnderPrefix(build("foo/bar", { org_id: "org-b" }), prefix))).toBe("prefix_mismatch");
    expect(code(() => policy.assertUnderPrefix(build("foo/bar", { data_class: "export_bundle" }), prefix))).toBe("prefix_mismatch");
    expect(code(() => policy.assertUnderPrefix(build("fo"), prefix))).toBe("prefix_mismatch");
  });

  it("prefix() uten delsti gir org/<org>/<klasse>; et ikke-kanonisk prefiks avvises", () => {
    expect(policy.prefix({ org_id: ORG, data_class: "vision_snapshot" })).toBe("org/org-a/vision_snapshot");
    expect(policy.prefix({ org_id: ORG, data_class: "vision_snapshot", path: "" })).toBe("org/org-a/vision_snapshot");
    expect(code(() => policy.assertUnderPrefix(build("x"), "org/org-a/vision_snapshot/"))).not.toBe("no_error");
    expect(code(() => policy.assertUnderPrefix(build("x"), "org/org-a"))).toBe("key_wrong_root");
    expect(code(() => policy.prefix({ org_id: "", data_class: "vision_snapshot" }))).toBe("org_invalid");
  });

  it("et prefiks med feil rot avvises som key_wrong_root (ikke bare «ikke kanonisk»): annen rot og ledende skråstrek", () => {
    expect(code(() => policy.assertUnderPrefix(build("x"), "orgs/org-a/vision_snapshot"))).toBe("key_wrong_root");
    expect(code(() => policy.assertUnderPrefix(build("x"), "/org/org-a/vision_snapshot"))).toBe("key_wrong_root");
    expect(code(() => policy.assertUnderPrefix(build("x"), "vision_snapshot/org-a/x"))).toBe("key_wrong_root");
  });
});
