import { describe, expect, it } from "vitest";
import { EMPTY_SUPPLY_FILES, NPMRC_CREDENTIAL_KEYS, SupplyFilesError, classifyLockEntry, compareSupplyFiles, npmrcLines, parseFlowMap, parseLockfile, shortList, workspaceSections } from "../supply-files.ts";
import { INTEGRITY, WORKSPACE, baseFiles, lockText, res } from "./supply-fixtures.mjs";

/** WP-OPS2b (B4): de rene sammenligningene bak dependency-check. Hver funnklasse har positiv og negativ kontroll; ingen registeroppslag. */
const files = (over = {}) => ({ ...EMPTY_SUPPLY_FILES, lockfile: baseFiles()["pnpm-lock.yaml"], workspace: WORKSPACE, ...over });
const compare = (before, after, dependencyChangeInPackageJson = true) => compareSupplyFiles(files(before), files(after), { dependencyChangeInPackageJson });
const codes = (report) => report.findings.map((f) => f.code);
const lockWith = (packages) => lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), ...packages });

describe("parseFlowMap", () => {
  it("leser enkle kart, siterte verdier og verdier med komma i sitat", () => {
    expect(parseFlowMap("{integrity: sha512-abc==, tarball: https://x.example/y.tgz}")).toEqual({ integrity: "sha512-abc==", tarball: "https://x.example/y.tgz" });
    expect(parseFlowMap("{tarball: 'https://x.example/a,b.tgz', integrity: sha512-q}")).toEqual({ tarball: "https://x.example/a,b.tgz", integrity: "sha512-q" });
    expect(parseFlowMap('{type: "git", commit: abc123}')).toEqual({ type: "git", commit: "abc123" });
    expect(parseFlowMap("{}")).toEqual({});
  });
  it.each(["", "integrity: x", "{integrity x}", "{a: 'ulukket}", "{a: 1, a: 2}", "{a: 'x' b: 'y'}", "[a, b]"])("avviser %j (aldri en gjetning)", (src) => {
    expect(parseFlowMap(src)).toBeNull();
  });
});

describe("parseLockfile", () => {
  it("leser packages-seksjonen: nøkler med og uten sitat, scopede navn og resolution", () => {
    const text = lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "@babel/runtime@7.28.4": res({ integrity: INTEGRITY(2) }) });
    const parsed = parseLockfile(text);
    expect(parsed.version).toBe("9.0");
    expect([...parsed.packages.keys()]).toEqual(["zod@3.25.76", "@babel/runtime@7.28.4"]);
    expect(parsed.packages.get("@babel/runtime@7.28.4")).toMatchObject({ name: "@babel/runtime", version: "7.28.4" });
    expect(parsed.packages.get("zod@3.25.76")?.resolution).toEqual({ integrity: INTEGRITY(1) });
  });
  it("URL-nøkler: navnet er det før første @ etter posisjon 0", () => {
    const parsed = parseLockfile(lockText({ "thing@https://x.example/t.tgz": res({ tarball: "https://x.example/t.tgz" }) }));
    expect(parsed.packages.get("thing@https://x.example/t.tgz")).toMatchObject({ name: "thing", version: "https://x.example/t.tgz" });
  });
  it("uten packages-seksjon er pakkelisten tom; CRLF og BOM tåles", () => {
    expect(parseLockfile("lockfileVersion: '9.0'\n\nimporters:\n").packages.size).toBe(0);
    expect(parseLockfile(`\uFEFF${lockText({ "a@1.0.0": res({ integrity: INTEGRITY(3) }) })}`.replace(/\n/g, "\r\n").replace(/^\uFEFF/, "")).packages.size).toBe(1);
  });
  it("feiler lukket for alt den ikke trygt kan lese", () => {
    expect(() => parseLockfile("importers:\n")).toThrow("lockfileVersion mangler");
    for (const version of ["6.0", "10.0", "9", "abc"]) expect(() => parseLockfile(`lockfileVersion: '${version}'\n`), version).toThrow(SupplyFilesError);
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n   rar@1.0.0:\n")).toThrow("uventet innrykk");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n    resolution: {}\n")).toThrow("uten pakke");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0: {}\n")).toThrow("uventet linje");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  noversion:\n")).toThrow("uten versjon");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n  a@1.0.0:\n")).toThrow("to ganger");
  });
  it("en resolution som ikke kan tolkes gir resolution: null (regnes som ikke-register)", () => {
    const parsed = parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n    resolution:\n      integrity: x\n");
    expect(parsed.packages.get("a@1.0.0")?.resolution).toBeNull();
  });
});

describe("classifyLockEntry", () => {
  const entry = (key, resolution) => ({ key, name: key.slice(0, key.indexOf("@", 1)), version: key.slice(key.indexOf("@", 1) + 1), resolution });
  it("registerpakke: semver + integritet", () => {
    expect(classifyLockEntry(entry("a@1.2.3", { integrity: "x" }))).toEqual({ registry: true, reason: "registry" });
    expect(classifyLockEntry(entry("a@1.2.3-rc.1+b.5", { integrity: "x" })).registry).toBe(true);
  });
  it("tarball mot standardregisteret er ikke «utenfor registeret»; andre verter er det", () => {
    expect(classifyLockEntry(entry("a@1.0.0", { integrity: "x", tarball: "https://registry.npmjs.org/a/-/a-1.0.0.tgz" })).registry).toBe(true);
    expect(classifyLockEntry(entry("a@1.0.0", { integrity: "x", tarball: "https://registry.npmjs.org.evil.example/a.tgz" }))).toEqual({ registry: false, reason: "tarball_outside_default_registry" });
    expect(classifyLockEntry(entry("a@1.0.0", { integrity: "x", tarball: "http://registry.npmjs.org/a.tgz" })).registry).toBe(false);
    expect(classifyLockEntry(entry("a@1.0.0", { integrity: "x", tarball: "https://other.example/a.tgz" })).registry).toBe(false);
  });
  it("git, katalog, manglende integritet, ikke-semver og uleselig resolution er alle ikke-register", () => {
    expect(classifyLockEntry(entry("a@1.0.0", { type: "git", repo: "r", commit: "c" }))).toEqual({ registry: false, reason: "git" });
    expect(classifyLockEntry(entry("a@1.0.0", { commit: "c" })).reason).toBe("git");
    expect(classifyLockEntry(entry("a@file:../a", { directory: "../a", type: "directory" })).registry).toBe(false);
    expect(classifyLockEntry(entry("a@1.0.0", { directory: "../a" }))).toEqual({ registry: false, reason: "directory" });
    expect(classifyLockEntry(entry("a@1.0.0", {}))).toEqual({ registry: false, reason: "no_integrity" });
    expect(classifyLockEntry(entry("a@1.0.0", { integrity: "" })).reason).toBe("no_integrity");
    expect(classifyLockEntry(entry("a@https://x.example/a.tgz", { integrity: "x" }))).toEqual({ registry: false, reason: "non_semver_version" });
    expect(classifyLockEntry(entry("a@1.0.0", null))).toEqual({ registry: false, reason: "resolution_unparsed" });
  });
});

describe("compareSupplyFiles: lockfil", () => {
  it("ingen endring: ingen funn og any_change=false", () => {
    const r = compare({}, {});
    expect(r).toMatchObject({ findings: [], packages_added: [], packages_removed: [], lockfile_changed: false, any_change: false });
  });
  it("lockfile_only_change: lockfil endret uten package.json-endring, uten forklaring i workspace/.npmrc/pnpmfile", () => {
    const r = compare({}, { lockfile: lockWith({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }) }, false);
    expect(codes(r)).toEqual(["lockfile_only_change"]);
    expect(r.findings[0]).toMatchObject({ severity: "owner_review", path: "pnpm-lock.yaml" });
    expect(r.packages_added).toEqual(["left-pad@1.3.0"]);
  });
  it("ikke lockfile_only_change når en package.json-avhengighet er endret", () => {
    expect(codes(compare({}, { lockfile: lockWith({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }) }, true))).toEqual([]);
  });
  it("ikke lockfile_only_change når en workspace-seksjon, .npmrc eller pnpmfile forklarer endringen (de har egne funn)", () => {
    const lock = { lockfile: lockWith({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }) };
    expect(codes(compare({}, { ...lock, workspace: `${WORKSPACE}catalog:\n  zod: ^3.25.0\n` }, false))).toEqual(["workspace_section_changed:catalog"]);
    expect(codes(compare({}, { ...lock, npmrc: { ".npmrc": "save-exact=true\n" } }, false))).toEqual(["npmrc_added:.npmrc"]);
    expect(codes(compare({}, { ...lock, pnpmfiles: { ".pnpmfile.cjs": "module.exports = {};\n" } }, false))).toEqual(["pnpmfile_added:.pnpmfile.cjs"]);
  });
  it("kommentar-/blank-linje-endring i workspace forklarer IKKE en lockfil som endres alene", () => {
    const r = compare({}, { lockfile: lockWith({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }), workspace: `# kommentar\n\n${WORKSPACE}` }, false);
    expect(codes(r)).toEqual(["lockfile_only_change"]);
  });
  it("mengden lagt til/fjernet er informasjon sortert på navn@versjon", () => {
    const before = { lockfile: lockWith({ "b@1.0.0": res({ integrity: INTEGRITY(2) }), "a@1.0.0": res({ integrity: INTEGRITY(3) }) }) };
    const after = { lockfile: lockWith({ "d@2.0.0": res({ integrity: INTEGRITY(5) }), "c@1.0.0": res({ integrity: INTEGRITY(6) }), "a@1.0.0": res({ integrity: INTEGRITY(3) }) }) };
    const r = compare(before, after, true);
    expect(r.packages_added).toEqual(["c@1.0.0", "d@2.0.0"]);
    expect(r.packages_removed).toEqual(["b@1.0.0"]);
    expect(codes(r)).toEqual([]);
  });
  it("ny pakke utenfor standardregisteret: tarball, git, katalog, uten integritet", () => {
    const cases = {
      tarball: res({ integrity: INTEGRITY(7), tarball: "https://elsewhere.example/p.tgz" }),
      git: res({ type: "git", repo: "https://git.example/p.git", commit: "0123456789abcdef" }),
      directory: res({ directory: "../p", type: "directory" }),
      no_integrity: res({ tarball: "https://registry.npmjs.org/p/-/p-1.0.0.tgz" })
    };
    for (const [reason, resolution] of Object.entries(cases)) {
      const r = compare({}, { lockfile: lockWith({ "p@1.0.0": resolution }) }, true);
      expect(codes(r), reason).toEqual(["lockfile_non_registry_resolution:p@1.0.0"]);
      expect(r.findings[0]?.detail, reason).toContain(reason === "tarball" ? "tarball_outside_default_registry" : reason);
      expect(r.findings[0]?.severity).toBe("owner_review");
    }
  });
  it("ny registerpakke (integritet, standardregister-tarball) gir ingen funn", () => {
    const resolution = res({ integrity: INTEGRITY(8), tarball: "https://registry.npmjs.org/p/-/p-1.0.0.tgz" });
    expect(codes(compare({}, { lockfile: lockWith({ "p@1.0.0": resolution }) }, true))).toEqual([]);
  });
  it("URL-en i en ikke-register-oppløsning skrives aldri i funnet", () => {
    const r = compare({}, { lockfile: lockWith({ "p@1.0.0": res({ integrity: INTEGRITY(7), tarball: "https://user-info.invalid/p.tgz?token=SENTINEL" }) }) }, true);
    expect(JSON.stringify(r.findings)).not.toContain("user-info.invalid");
    expect(JSON.stringify(r.findings)).not.toContain("SENTINEL");
  });
  it("fjernet integritet og endret integritet for SAMME navn@versjon", () => {
    const before = { lockfile: lockWith({ "p@1.0.0": res({ integrity: INTEGRITY(7) }) }) };
    const removed = compare(before, { lockfile: lockWith({ "p@1.0.0": res({ tarball: "https://registry.npmjs.org/p/-/p-1.0.0.tgz" }) }) }, true);
    expect(codes(removed)).toEqual(["lockfile_integrity_removed:p@1.0.0"]);
    const changed = compare(before, { lockfile: lockWith({ "p@1.0.0": res({ integrity: INTEGRITY(9) }) }) }, true);
    expect(codes(changed)).toEqual(["lockfile_integrity_changed:p@1.0.0"]);
    const same = compare(before, { lockfile: lockWith({ "p@1.0.0": res({ integrity: INTEGRITY(7) }), "q@1.0.0": res({ integrity: INTEGRITY(1) }) }) }, true);
    expect(codes(same)).toEqual([]);
  });
  it("en eksisterende pakke som får en ikke-register-oppløsning (samme integritet) flagges; en fjernet ikke-register-pakke gjør ikke", () => {
    const base = res({ integrity: INTEGRITY(7) });
    const before = { lockfile: lockWith({ "p@1.0.0": base }) };
    const swapped = compare(before, { lockfile: lockWith({ "p@1.0.0": res({ integrity: INTEGRITY(7), tarball: "https://elsewhere.example/p.tgz" }) }) }, true);
    expect(codes(swapped)).toEqual(["lockfile_non_registry_resolution:p@1.0.0"]);
    const gone = compare({ lockfile: lockWith({ "g@1.0.0": res({ type: "git", repo: "r", commit: "c" }) }) }, { lockfile: lockWith({}) }, true);
    expect(codes(gone)).toEqual([]);
    expect(gone.packages_removed).toEqual(["g@1.0.0"]);
  });
  it("lockfil lagt til eller fjernet er funn; versjonsendring 9.0 -> 9.1 er kun informasjon", () => {
    expect(codes(compare({ lockfile: null }, {}, true))).toContain("lockfile_added");
    expect(codes(compare({}, { lockfile: null }, true))).toContain("lockfile_removed");
    const v = compare({}, { lockfile: baseFiles()["pnpm-lock.yaml"].replace("'9.0'", "'9.1'") }, true);
    expect(v.findings).toEqual([expect.objectContaining({ code: "lockfile_version_changed", severity: "info" })]);
  });
  it("en lockfil som ikke kan tolkes kaster (aldri «ingen funn»)", () => {
    expect(() => compare({}, { lockfile: "lockfileVersion: '12.0'\n" }, true)).toThrow(SupplyFilesError);
    expect(() => compare({ lockfile: "søppel" }, {}, true)).toThrow(SupplyFilesError);
  });
});

describe("compareSupplyFiles: pnpm-workspace.yaml", () => {
  it("workspaceSections: toppnivånøkler med normalisert innhold; kommentarer og blanke linjer ignoreres", () => {
    const m = workspaceSections("# c\npackages:\n  - 'a/*'\n\n  # k\n  - 'b/*'\ncatalog:\n  zod: ^3.0.0\nonlyBuiltDependencies:\n- esbuild\nloose: true\n");
    expect([...m.keys()]).toEqual(["packages", "catalog", "onlyBuiltDependencies", "loose"]);
    expect(m.get("packages")).toBe("\n  - 'a/*'\n  - 'b/*'");
    expect(m.get("onlyBuiltDependencies")).toBe("\n- esbuild");
    expect(m.get("loose")).toBe("true");
  });
  it.each([
    ["flere dokumenter", "packages:\n  - a\n---\nx: 1\n"],
    ["tab i innrykk", "packages:\n\t- a\n"],
    ["innrykk uten nøkkel", "  - a\n"],
    ["ukjent toppnivålinje", "packages:\n  - a\nhei du\n"],
    ["duplisert nøkkel", "packages:\n  - a\npackages:\n  - b\n"]
  ])("kaster for %s", (_n, text) => {
    expect(() => workspaceSections(text)).toThrow(SupplyFilesError);
  });
  it("pakkeglober, catalog, overrides og onlyBuiltDependencies: endring, tillegg og fjerning er funn", () => {
    const base = `${WORKSPACE}catalog:\n  zod: ^3.25.0\noverrides:\n  lodash: 4.17.21\nonlyBuiltDependencies:\n  - esbuild\n`;
    const edit = (text) => codes(compare({ workspace: base }, { workspace: text }, true));
    expect(edit(base.replace('"modules/*"', '"modules/*"\n  - "extra/*"'))).toEqual(["workspace_section_changed:packages"]);
    expect(edit(base.replace("^3.25.0", "^3.26.0"))).toEqual(["workspace_section_changed:catalog"]);
    expect(edit(base.replace("4.17.21", "npm:evil@1.0.0"))).toEqual(["workspace_section_changed:overrides"]);
    expect(edit(base.replace("  - esbuild", "  - esbuild\n  - evil-postinstall"))).toEqual(["workspace_section_changed:onlyBuiltDependencies"]);
    expect(edit(base.replace("overrides:\n  lodash: 4.17.21\n", ""))).toEqual(["workspace_section_changed:overrides"]);
    expect(edit(`${base}patchedDependencies:\n  zod@3.25.76: patches/zod.patch\n`)).toEqual(["workspace_section_changed:patchedDependencies"]);
    expect(edit(base)).toEqual([]);
  });
  it("kommentar- og blank-endringer er ingen endring", () => {
    const r = compare({}, { workspace: `# ny kommentar\n\n${WORKSPACE}\n\n` }, true);
    expect(r.findings).toEqual([]);
    expect(r.workspace_changed).toBe(false);
    expect(r.any_change).toBe(false);
  });
  it("ny og fjernet workspace-fil er funn", () => {
    expect(codes(compare({ workspace: null }, {}, true))).toContain("workspace_file_added");
    expect(codes(compare({}, { workspace: null }, true))).toContain("workspace_file_removed");
  });
});

describe("compareSupplyFiles: .npmrc", () => {
  const KEY = ["_auth", "Token"].join("");
  const SECRET = ["synthetic", "value", "not", "a", "secret"].join("-");
  const npmrc = (text, path = ".npmrc") => ({ npmrc: { [path]: text } });

  it("npmrcLines: kommentarer, seksjoner og blanke linjer hoppes over; siste ledd i nøkkelen brukes", () => {
    const l = npmrcLines(`; c\n# c\n[sec]\n\nregistry = https://r.example/\n//host.example/:${KEY}=${SECRET}\n@scope:registry=https://s.example/\n`);
    expect(l.map((x) => [x.line, x.last, x.credential])).toEqual([[5, "registry", null], [6, "_authtoken", "key"], [7, "registry", null]]);
  });
  it.each(NPMRC_CREDENTIAL_KEYS)("legitimasjonsnøkkelen %s avvises (også med vert-prefiks, store/små bokstaver og mellomrom)", (key) => {
    for (const line of [`${key}=${SECRET}`, `//h.example/:${key.toUpperCase()} = ${SECRET}`, `  ${key}  =  \${NPM_VAR}`]) {
      const r = compare({}, npmrc(`${line}\n`), true);
      expect(r.findings.filter((f) => f.severity === "rejected"), line).toHaveLength(1);
    }
  });
  it("URL med innebygd legitimasjon i en verdi avvises", () => {
    for (const value of ["https://user:pw@r.example/", "https://token@r.example/"]) {
      expect(compare({}, npmrc(`registry=${value}\n`), true).findings.filter((f) => f.severity === "rejected"), value).toHaveLength(1);
    }
    expect(compare({}, npmrc("registry=https://r.example/path\n"), true).findings.filter((f) => f.severity === "rejected")).toHaveLength(0);
  });
  it("verdien (og verten) skrives ALDRI i et funn", () => {
    const r = compare({}, npmrc(`//private-host.invalid/:${KEY}=${SECRET}\nregistry=https://user:${SECRET}@other-host.invalid/\n`), true);
    const json = JSON.stringify(r);
    for (const leak of [SECRET, "private-host.invalid", "other-host.invalid"]) expect(json, leak).not.toContain(leak);
    expect(r.findings.filter((f) => f.severity === "rejected")).toHaveLength(2);
  });
  it("ny .npmrc og endret .npmrc krever eierens oppmerksomhet; nøstet .npmrc også; uendret gjør ikke", () => {
    expect(codes(compare({}, npmrc("save-exact=true\n"), true))).toEqual(["npmrc_added:.npmrc"]);
    expect(codes(compare({}, npmrc("save-exact=true\n", "apps/web/.npmrc"), true))).toEqual(["npmrc_added:apps/web/.npmrc"]);
    expect(codes(compare(npmrc("save-exact=true\n"), npmrc("save-exact=false\n"), true))).toEqual(["npmrc_changed:.npmrc"]);
    expect(codes(compare(npmrc("registry=https://a.example/\n"), npmrc("registry=https://b.example/\n"), true))).toEqual(["npmrc_changed:.npmrc"]);
    expect(codes(compare(npmrc("save-exact=true\n"), npmrc("save-exact=true\n"), true))).toEqual([]);
  });
  it("kommentar-, blank- og mellomromsendringer i en .npmrc er ingen endring", () => {
    const r = compare(npmrc("save-exact=true\n"), npmrc("# kommentar\n\n  save-exact = true  \n"), true);
    expect(r.findings).toEqual([]);
    expect(r.npmrc_changed).toBe(false);
  });
  it("en .npmrc med legitimasjon som IKKE er endret er fortsatt avvist (varig brudd)", () => {
    const same = npmrc(`${KEY}=${SECRET}\n`);
    expect(compare(same, same, true).findings.map((f) => f.severity)).toEqual(["rejected"]);
  });
  it("hver .npmrc-sti vurderes for seg: en nøstet fil med legitimasjon er avvist selv om rot-.npmrc er uendret", () => {
    const root = { ".npmrc": "save-exact=true\n" };
    const r = compare({ npmrc: root }, { npmrc: { ...root, "apps/web/.npmrc": `${KEY}=${SECRET}\n` } }, true);
    expect(codes(r).sort()).toEqual(["npmrc_added:apps/web/.npmrc", "npmrc_credential:apps/web/.npmrc:1"]);
    expect(r.findings.filter((f) => f.severity === "rejected").map((f) => f.path)).toEqual(["apps/web/.npmrc"]);
  });
  it("fjernet .npmrc er kun informasjon", () => {
    const r = compare(npmrc("save-exact=true\n"), {}, true);
    expect(r.findings).toEqual([expect.objectContaining({ code: "npmrc_removed:.npmrc", severity: "info" })]);
  });
});

describe("compareSupplyFiles: .pnpmfile", () => {
  it("ny og endret pnpmfile (cjs og mjs, alle nivåer) krever eierens oppmerksomhet; fjernet er informasjon; uendret er stille", () => {
    const a = { ".pnpmfile.cjs": "module.exports = {};\n" };
    expect(codes(compare({}, { pnpmfiles: a }, true))).toEqual(["pnpmfile_added:.pnpmfile.cjs"]);
    expect(codes(compare({}, { pnpmfiles: { "x/.pnpmfile.mjs": "export default {};\n" } }, true))).toEqual(["pnpmfile_added:x/.pnpmfile.mjs"]);
    expect(codes(compare({ pnpmfiles: a }, { pnpmfiles: { ".pnpmfile.cjs": "module.exports = { hooks: {} };\n" } }, true))).toEqual(["pnpmfile_changed:.pnpmfile.cjs"]);
    expect(compare({ pnpmfiles: a }, {}, true).findings).toEqual([expect.objectContaining({ code: "pnpmfile_removed:.pnpmfile.cjs", severity: "info" })]);
    expect(codes(compare({ pnpmfiles: a }, { pnpmfiles: { ".pnpmfile.cjs": "module.exports = {};\r\n" } }, true))).toEqual([]);
  });
});

describe("shortList", () => {
  it("avkorter lange lister", () => {
    expect(shortList(["a", "b"])).toBe("a, b");
    expect(shortList(Array.from({ length: 5 }, (_, i) => `p${i}`), 2)).toBe("p0, p1 ... og 3 til");
  });
});
