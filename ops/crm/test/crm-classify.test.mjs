import { describe, expect, it } from "vitest";
import { CATEGORIES, assertNoSecrets, escapeBytes, escapeName, isSafeDisplayPath, isSafeModuleId, isSafeText, canonicalJson, decodeName, errCode, isInsideOrEqual, parseFlags, parseLimit, secretKinds, sha256Hex, ToolError } from "../crm-common.mjs";
import { classifyContent, classifyEntry, extOf, pruneKindOf } from "../crm-inventory.mjs";

/**
 * WP-JX4a: rene funksjoner. Kategori og innholdsklasse avgjøres av NAVN, endelse og magiske bytes, aldri av tolkning av innholdet. Alt her er ren data inn og ut (ingen filsystem).
 */
const segs = (p) => p.split("/");

describe("classifyEntry: kategori fra navn og sti (lukket liste)", () => {
  const CASES = [
    ["src/app.js", "source"],
    ["src/util.ts", "source"],
    ["app/models/user.py", "source"],
    ["main.go", "source"],
    ["scripts/run.sh", "source"],
    ["src/token.service.ts", "source"],
    ["src/auth/password.js", "source"],
    ["src/notice.js", "source"],
    ["src/app.test.js", "test"],
    ["tests/helper.js", "test"],
    ["spec/user_spec.rb", "test"],
    ["test_users.py", "test"],
    ["pkg/users_test.go", "test"],
    ["db/migrations/001_init.sql", "migration"],
    ["db/migrate/20240101_add.rb", "migration"],
    ["sql/V1__init.sql", "migration"],
    ["sql/001-init.sql", "migration"],
    ["x/1.up.sql", "migration"],
    ["db/schema.sql", "data_dump"],
    ["backup/dump.sql", "data_dump"],
    ["data/export.csv", "data_dump"],
    ["data/x.ndjson", "data_dump"],
    ["api/openapi.yaml", "api_definition"],
    ["swagger.json", "api_definition"],
    ["schema.graphql", "api_definition"],
    ["svc/api.proto", "api_definition"],
    ["x.postman_collection.json", "api_definition"],
    ["web/index.html", "ui"],
    ["web/style.css", "ui"],
    ["src/App.vue", "ui"],
    ["src/App.jsx", "ui"],
    ["icons/logo.svg", "ui"],
    ["package.json", "config"],
    ["yarn.lock", "config"],
    ["config/app.yml", "config"],
    [".eslintrc", "config"],
    ["Dockerfile", "config"],
    [".env.example", "config"],
    ["Gemfile", "config"],
    ["app.csproj", "config"],
    ["README.md", "doc"],
    ["docs/guide.txt", "doc"],
    ["CHANGELOG", "doc"],
    ["LICENSE", "licence"],
    ["LICENSE.md", "licence"],
    ["LICENSE-MIT", "licence"],
    ["COPYING", "licence"],
    ["licenses/apache.txt", "licence"],
    [".env", "secret_candidate"],
    [".env.production", "secret_candidate"],
    ["id_rsa", "secret_candidate"],
    ["certs/server.pem", "secret_candidate"],
    ["config/credentials.json", "secret_candidate"],
    ["secrets.yml", "secret_candidate"],
    ["config/api_keys.json", "secret_candidate"],
    ["private-key.txt", "secret_candidate"],
    [".ssh/known_hosts", "secret_candidate"],
    ["prod.env", "secret_candidate"],
    ["lib/x.pyc", "build_output"],
    ["public/app.min.js", "build_output"],
    ["Foo.class", "build_output"],
    ["libx.so", "build_output"],
    ["app.js.map", "build_output"],
    ["weird.xyz", "unknown"],
    ["noext", "unknown"]
  ];
  it.each(CASES)("%s -> %s", (path, expected) => {
    expect(classifyEntry({ segs: segs(path) })).toBe(expected);
  });

  it("kategorien er alltid fra den lukkede listen (også for tilfeldige navn)", () => {
    const names = ["a", "a.b", ".x", "..x", "x.", "A.JS", "z.tar.gz", "Makefile", "x.PNG", "ünï.js", "a b.md", "-.-", "~$tmp.doc"];
    for (const n of names) expect(CATEGORIES).toContain(classifyEntry({ segs: segs(`d/${n}`) }));
  });

  it("innholdsklassen og størrelsen styrer binær og datadump", () => {
    expect(classifyEntry({ segs: ["assets", "logo.png"], content: "binary_allowed" })).toBe("binary");
    expect(classifyEntry({ segs: ["blob.bin"], content: "binary_unknown" })).toBe("binary");
    expect(classifyEntry({ segs: ["data.sqlite"], content: "binary_unknown" })).toBe("data_dump");
    expect(classifyEntry({ segs: ["evil.js"], content: "binary_disguised" })).toBe("binary");
    expect(classifyEntry({ segs: ["big.json"], size: 2 * 1024 * 1024 })).toBe("data_dump");
    expect(classifyEntry({ segs: ["small.json"], size: 100 })).toBe("config");
    expect(classifyEntry({ segs: ["huge.png"], content: "unread" })).toBe("binary");
  });

  it("hemmelighetsnavn og byggutdata slår alt annet (også en testfil eller en migrasjon)", () => {
    expect(classifyEntry({ segs: ["tests", "secrets.yml"] })).toBe("secret_candidate");
    expect(classifyEntry({ segs: ["db", "migrations", "creds.pem"] })).toBe("secret_candidate");
    expect(classifyEntry({ segs: ["tests", "fixture.pyc"] })).toBe("build_output");
  });

  it("filendelse: punktfiler uten endelse og store bokstaver", () => {
    expect(extOf(".env")).toBe("");
    expect(extOf("a.b.c")).toBe("c");
    expect(extOf("noext")).toBe("");
    expect(extOf("x.")).toBe("");
  });
});

describe("pruneKindOf: kataloger vi ikke vandrer inn i", () => {
  it.each([
    ["node_modules", "dependency_cache"],
    ["vendor", "dependency_cache"],
    ["venv", "dependency_cache"],
    ["site-packages", "dependency_cache"],
    ["dist", "build_output"],
    ["build", "build_output"],
    ["target", "build_output"],
    [".next", "build_output"],
    ["__pycache__", "build_output"],
    ["foo.egg-info", "build_output"],
    [".git", "vcs_metadata"],
    [".svn", "vcs_metadata"],
    [".hg", "vcs_metadata"],
    ["src", null],
    ["lib", null],
    ["node_modules2", null]
  ])("%s -> %s", (name, kind) => {
    expect(pruneKindOf(name)).toBe(kind);
  });
});

describe("classifyContent: magiske bytes og endelse må stemme for tillatte binærfiler", () => {
  const b = (...bytes) => Buffer.from(bytes);
  const ascii = (s) => Buffer.from(s, "latin1");
  const ALLOWED = [
    ["png", b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2)],
    ["jpg", b(0xff, 0xd8, 0xff, 0xe0, 0, 16)],
    ["jpeg", b(0xff, 0xd8, 0xff, 0xdb)],
    ["gif", Buffer.concat([ascii("GIF89a"), b(1, 0, 1, 0)])],
    ["gif", Buffer.concat([ascii("GIF87a"), b(1, 0, 1, 0)])],
    ["webp", Buffer.concat([ascii("RIFF"), b(4, 0, 0, 0), ascii("WEBPVP8 ")])],
    ["ico", b(0, 0, 1, 0, 1, 0)],
    ["pdf", ascii("%PDF-1.7\n")],
    ["woff", Buffer.concat([ascii("wOFF"), b(0, 1, 0, 0)])],
    ["woff2", Buffer.concat([ascii("wOF2"), b(0, 1, 0, 0)])],
    ["ttf", b(0, 1, 0, 0, 0, 12)],
    ["ttf", Buffer.concat([ascii("true"), b(0, 1)])],
    ["otf", Buffer.concat([ascii("OTTO"), b(0, 1)])]
  ];
  it.each(ALLOWED)("%s med riktige magiske bytes er tillatt", (ext, buf) => {
    expect(classifyContent(buf, ext).content).toBe("binary_allowed");
  });
  it.each(ALLOWED.map(([ext]) => [ext]))("%s med feil innhold er binary_mismatch (også ren tekst og 0 byte)", (ext) => {
    expect(classifyContent(Buffer.from("just text\n"), ext).content).toBe("binary_mismatch");
    expect(classifyContent(Buffer.alloc(0), ext).content).toBe("binary_mismatch");
    expect(classifyContent(b(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0), ext).content).toBe("binary_mismatch");
  });

  it("tekst er tekst, tom fil er tekst med empty-markering", () => {
    expect(classifyContent(Buffer.from("hello\n"), "txt")).toMatchObject({ content: "text", text: "hello\n", utf16: false, invalidUtf8: false, empty: false });
    expect(classifyContent(Buffer.alloc(0), "js")).toMatchObject({ content: "text", text: "", empty: true });
  });

  it("binær under en tekstendelse er binary_disguised; ellers binary_unknown", () => {
    expect(classifyContent(b(0x68, 0, 0x69), "js").content).toBe("binary_disguised");
    expect(classifyContent(b(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0x41), "txt").content).toBe("binary_disguised");
    expect(classifyContent(Buffer.concat([ascii("%PDF-1.4\n"), ascii("not text")]), "md").content).toBe("binary_disguised");
    expect(classifyContent(b(0, 1, 2, 3), "bin").content).toBe("binary_unknown");
    expect(classifyContent(b(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0x41), "dat").content).toBe("binary_unknown");
    expect(classifyContent(b(0, 1, 2, 3), "").content).toBe("binary_unknown");
  });

  it("ZIP, GZIP, SQLite og Mach-O gjenkjennes uten null-byte", () => {
    expect(classifyContent(Buffer.concat([ascii("PK"), b(3, 4), ascii("abcdef")]), "txt").content).toBe("binary_disguised");
    expect(classifyContent(b(0x1f, 0x8b, 0x08, 0x41, 0x42), "log").content).toBe("binary_unknown");
    expect(classifyContent(Buffer.concat([ascii("SQLite format 3"), b(0x20)]), "json").content).toBe("binary_disguised");
    expect(classifyContent(b(0xca, 0xfe, 0xba, 0xbe, 0x41), "dat").content).toBe("binary_unknown");
  });

  it("mange kontrolltegn uten null-byte gir binær; noen få (tab, linjeskift, ESC) gjør det ikke", () => {
    expect(classifyContent(Buffer.concat([Buffer.alloc(30, 1), ascii("abc")]), "txt").content).toBe("binary_disguised");
    expect(classifyContent(Buffer.from(`a\tb\r\nc${String.fromCharCode(27)}[0m\n`), "txt").content).toBe("text");
    expect(classifyContent(Buffer.concat([Buffer.alloc(5, 1), ascii("x".repeat(500))]), "txt").content).toBe("text");
  });

  it("grensene for kontrolltegn: mer enn åtte OG mer enn én prosent av innholdet gir binær, ellers er det tekst", () => {
    const ctl = (n, total) => Buffer.concat([Buffer.alloc(n, 1), ascii("a".repeat(total - n))]);
    expect(classifyContent(ctl(8, 100), "txt").content).toBe("text");
    expect(classifyContent(ctl(9, 100), "txt").content).toBe("binary_disguised");
    expect(classifyContent(ctl(9, 5000), "txt").content).toBe("text");
    expect(classifyContent(ctl(9, 900), "txt").content).toBe("text");
    expect(classifyContent(ctl(9, 899), "txt").content).toBe("binary_disguised");
    expect(classifyContent(ctl(9, 5000), "dat").content).toBe("text");
    expect(classifyContent(ctl(9, 100), "dat").content).toBe("binary_unknown");
  });

  it("UTF-16 med BOM er tekst og dekodes (både LE og BE); ugyldig UTF-16 er binær", () => {
    const le = Buffer.concat([b(0xff, 0xfe), Buffer.from("hei verden", "utf16le")]);
    const be = Buffer.from(le).swap16();
    expect(classifyContent(le, "txt")).toMatchObject({ content: "text", text: "hei verden", utf16: true });
    expect(classifyContent(be, "txt")).toMatchObject({ content: "text", text: "hei verden", utf16: true });
    expect(classifyContent(Buffer.concat([b(0xff, 0xfe), Buffer.from("odd", "utf16le"), b(0x41)]), "txt").content).toBe("binary_disguised");
    expect(classifyContent(Buffer.concat([b(0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00)]), "dat").content).toBe("binary_unknown");
  });

  it("UTF-16 som dekodes til en null-byte er binær (tekst inneholder aldri NUL), og samme tekst uten NUL er tekst", () => {
    const withNul = `ab${String.fromCharCode(0)}cd`;
    const le = (s) => Buffer.concat([b(0xff, 0xfe), Buffer.from(s, "utf16le")]);
    const be = (s) => Buffer.concat([b(0xfe, 0xff), Buffer.from(s, "utf16le").swap16()]);
    expect(classifyContent(le(withNul), "txt").content).toBe("binary_disguised");
    expect(classifyContent(be(withNul), "txt").content).toBe("binary_disguised");
    expect(classifyContent(le(withNul), "dat").content).toBe("binary_unknown");
    expect(classifyContent(le("abcd"), "txt")).toMatchObject({ content: "text", text: "abcd", utf16: true });
    expect(classifyContent(be("abcd"), "txt")).toMatchObject({ content: "text", text: "abcd", utf16: true });
  });

  it("ugyldig UTF-8 (Latin-1) er fortsatt tekst, men markeres og dekodes tapsbringende", () => {
    const r = classifyContent(b(0x63, 0x61, 0x66, 0xe9, 0x0a), "txt");
    expect(r.content).toBe("text");
    expect(r.invalidUtf8).toBe(true);
    expect(r.text).toContain("caf");
  });
});

describe("tegn og stier: escape er injektivt og aldri rå kontrolltegn", () => {
  const BS = String.fromCharCode(92);
  it("escapeName: kontroll-, bidi-, null-bredde- og linjeskilletegn skrives som synlig escape", () => {
    const ch = (cp) => `x${String.fromCodePoint(cp)}y`;
    const hostile = ["a\nb", "a\tb", ch(0x1b), ch(0x202e), ch(0x200b), ch(0xa0), ch(0x2028), ch(0xfeff), ch(0), ch(0xe000), ch(0x2003)];
    for (const h of hostile) {
      const e = escapeName(h);
      expect(/[\p{C}\p{Zl}\p{Zp}]/u.test(e)).toBe(false);
      expect([...e].every((c) => c === " " || !/\p{Z}/u.test(c))).toBe(true);
      expect(e).toContain(`${BS}u{`);
    }
    expect(escapeName("vanlig navn.js")).toBe("vanlig navn.js");
  });
  it("escapeName er injektiv: en bokstavelig escape-tekst og selve tegnet gir ulik visning", () => {
    const literal = `a${BS}u{a}b`;
    expect(escapeName(literal)).not.toBe(escapeName("a\nb"));
    expect(escapeName(`a${BS}b`)).toBe(`a${BS}${BS}b`);
    const seen = new Map();
    for (const s of ["a\nb", literal, `a${BS}${BS}u{a}b`, "a b", `a${String.fromCodePoint(0xa0)}b`, "a\tb", `a${BS}tb`]) {
      const e = escapeName(s);
      expect(seen.has(e)).toBe(false);
      seen.set(e, s);
    }
  });
  it("escapeBytes: ugyldig UTF-8 skrives byte for byte, og omvendt skråstrek dobles", () => {
    expect(escapeBytes(Buffer.from([0x61, 0xff, 0x62, 0x5c, 0x0a]))).toBe(`a${BS}x{ff}b${BS}${BS}${BS}x{0a}`);
    // grensene for synlig ASCII: 0x20 og 0x7e står rått, 0x1f og 0x7f (DEL) og alt over skrives som x{HH}
    expect(escapeBytes(Buffer.from([0x1f, 0x20, 0x7e, 0x7f, 0x80]))).toBe(`${BS}x{1f} ~${BS}x{7f}${BS}x{80}`);
    expect(decodeName(Buffer.from([0xff, 0x61]))).toMatchObject({ valid: false });
    expect(decodeName(Buffer.from("æøå"))).toEqual({ text: "æøå", valid: true });
  });
  it("isSafeDisplayPath avviser tomme ledd, . og .., absolutte stier og kontrolltegn", () => {
    for (const bad of ["", ".", "..", "a/../b", "/abs", "a//b", "a/./b", "a\nb", `a${String.fromCodePoint(0x202e)}b`, "x".repeat(5000), 42, null, undefined]) expect(isSafeDisplayPath(bad)).toBe(false);
    for (const ok of ["a", "a/b/c.js", "æøå/x y.txt", "a.b/.hidden"]) expect(isSafeDisplayPath(ok)).toBe(true);
    expect(isSafeModuleId(".")).toBe(true);
    expect(isSafeModuleId("a/b")).toBe(true);
    expect(isSafeModuleId("..")).toBe(false);
    expect(isSafeText("MIT")).toBe(true);
    expect(isSafeText("a\nb")).toBe(false);
    expect(isSafeText("x".repeat(401), 400)).toBe(false);
  });
  it("isInsideOrEqual er rene strengsammenligninger med skråstrekgrense", () => {
    expect(isInsideOrEqual("/a/b", "/a")).toBe(true);
    expect(isInsideOrEqual("/a", "/a")).toBe(true);
    expect(isInsideOrEqual("/ab", "/a")).toBe(false);
    expect(isInsideOrEqual("/a", "/a/b")).toBe(false);
  });
});

describe("hjelpere: kanonisk JSON, hash, feilkoder og kommandolinje", () => {
  it("kanonisk JSON sorterer nøkler rekursivt og er uavhengig av innsettingsrekkefølge (også __proto__)", () => {
    const a = { b: 1, a: { d: 1, c: [{ y: 1, x: 2 }] } };
    const b = { a: { c: [{ x: 2, y: 1 }], d: 1 }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    const hostile = JSON.parse('{"__proto__": {"x": 1}, "a": 1}');
    expect(canonicalJson(hostile)).toContain('"__proto__"');
    expect({}.x).toBeUndefined();
  });
  it("sha256Hex gir kjente verdier", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("errCode gir kun en lukket feilkode, aldri meldingen", () => {
    expect(errCode(Object.assign(new Error("/secret/path"), { code: "EACCES" }))).toBe("EACCES");
    expect(errCode(Object.assign(new Error("x"), { code: "not a code /etc" }))).toBe("UNKNOWN");
    expect(errCode(null)).toBe("UNKNOWN");
    expect(errCode("EACCES")).toBe("UNKNOWN");
  });
  it("parseFlags: kjente valg, verdi påkrevd, ingen dubletter, og ukjente argumenter ekkoes aldri", () => {
    const spec = { values: { "--a": "once", "--m": "many" }, bools: ["--b"] };
    expect(parseFlags(["--a", "1", "--b", "--m", "x", "--m", "y"], spec)).toEqual(new Map([["--a", "1"], ["--b", true], ["--m", ["x", "y"]]]));
    const hostile = `${"gh"}${"p_"}${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    for (const argv of [["--a"], ["--a", "--b"], ["--a", "1", "--a", "2"], ["--zzz", "1"], [hostile], [`--${hostile}`, "v"], ["--a", "1", hostile]]) {
      let thrown;
      try {
        parseFlags(argv, spec);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ToolError);
      expect(thrown.exitCode).toBe(2);
      expect(thrown.message).not.toContain(hostile);
    }
  });
  it("parseFlags: bare spesifikasjonens EGNE valg gjelder (en arvet egenskap er ikke et kjent valg)", () => {
    const values = Object.create({ "--arvet": "once" });
    values["--eget"] = "once";
    const spec = { values, bools: [] };
    expect(parseFlags(["--eget", "1"], spec)).toEqual(new Map([["--eget", "1"]]));
    expect(() => parseFlags(["--arvet", "1"], spec)).toThrow(ToolError);
    for (const name of ["--constructor", "--toString", "--__proto__", "--hasOwnProperty", "--valueOf"]) expect(() => parseFlags([name, "1"], { values: {}, bools: [] })).toThrow(ToolError);
  });
  it("secretKinds og assertNoSecrets: en funntype utenfor det lukkede ordforrådet blir unknown_type (et funn skjules aldri) og står aldri rått i meldingen", () => {
    const odd = "Odd Kind /etc/passwd";
    const finding = (kind) => ({ kind, count: 1 });
    const fake = (findings) => ({ scanSecretSpans: () => [], scanForSecrets: () => ({ text: "x", findings }) });
    const hostile = fake([finding(odd), finding("private_key"), finding("UPPER"), finding("a".repeat(41)), finding("private_key")]);
    expect(secretKinds(hostile, "t")).toEqual(["private_key", "unknown_type"]);
    expect(secretKinds(fake([finding("a".repeat(40))]), "t")).toEqual(["a".repeat(40)]);
    expect(secretKinds(fake([]), "t")).toEqual([]);
    let err;
    try {
      assertNoSecrets(hostile, "t", "teksten");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({ code: "output_contains_secret", exitCode: 2 });
    expect(err.message).toContain("teksten inneholder noe som ligner en hemmelighet (private_key, unknown_type)");
    expect(err.message).not.toContain(odd);
    expect(() => assertNoSecrets(fake([]), "t", "teksten")).not.toThrow();
  });
  it("parseLimit: kun sifre mellom 1 og taket", () => {
    expect(parseLimit("--x", "5", 10)).toBe(5);
    for (const bad of ["0", "11", "-1", "1.5", "1e3", " 5", "5 ", "abc", "", "0x10", "9".repeat(20)]) expect(() => parseLimit("--x", bad, 10)).toThrow(ToolError);
  });
});
