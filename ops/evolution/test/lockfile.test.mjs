import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SupplyFilesError, parseLockYaml } from "../lockfile-yaml.ts";
import { classifyLockEntry, emptyImporterChanges, parseLockfile, removeDepSuffix } from "../lockfile.ts";
import { EMPTY_SUPPLY_FILES, compareSupplyFiles, workspaceMatcher } from "../supply-files.ts";
import { INTEGRITY, WORKSPACE, lockText, res } from "./supply-fixtures.mjs";

/** WP-OPS2b (B4): den strenge lockfilleseren, lockfilens betydning og sammenligningen av den. Fixturer bygges ved kjøring; ingen registeroppslag. */
const ROOT = new URL("../../../", import.meta.url);
const repoText = (path) => readFileSync(new URL(path, ROOT), "utf8");
const plain = (node) => (node instanceof Map ? Object.fromEntries([...node].map(([k, v]) => [k, plain(v)])) : Array.isArray(node) ? node.map(plain) : node);
const parse = (text) => plain(parseLockYaml(text));

const BASE = lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "a@1.0.0": res({ integrity: INTEGRITY(2) }) });
/** Legger inn tekst rett etter `packages:`-linjen. */
const inPackages = (snippet) => BASE.replace("packages:\n\n", `packages:\n\n${snippet}`);
const afterLine = (needle, snippet) => BASE.replace(`${needle}\n`, `${needle}\n${snippet}`);
const entry = (key) => `  ${key}:\n    resolution: {integrity: ${INTEGRITY(9)}}\n\n`;

describe("parseLockYaml: det pnpm skriver", () => {
  it("leser mappinger, lister, flow-samlinger, siterte nøkler og escapes", () => {
    const text = [
      "lockfileVersion: '9.0'", "",
      "settings:", "  autoInstallPeers: true", "  peersSuffixMaxLength: 1000", "",
      "importers:", "", "  .:", "    dependencies:", "      os: {specifier: ^0.1.0, version: 0.1.0}", "",
      "  os: {dependencies: {a: {specifier: '1', version: 1.0.0}}}", "",
      "packages:", "",
      "  '@s/n@1.0.0':", `    resolution: {integrity: ${INTEGRITY(1)}}`, "    engines: {node: '>=18'}", "    cpu: [x64, arm64]", "    os: [linux]", "    libc: []", "",
      "snapshots:", "",
      "  '@s/n@1.0.0': {}", "",
      "  x@1.0.0:", "    transitivePeerDependencies:", "      - a", "      - 'b c'", '    optional: true', "",
      "overrides:", "  a>b: '1'", "  d: \"tab\\there \\u00e9 \\x41 \\U0001F600\"", "  e: npm:f@1", "  g: a,b]}", "  h: it''s", "  i: '-'", "  j: ~", "  k: null", ""
    ].join("\n");
    expect(parse(text)).toEqual({
      lockfileVersion: "9.0",
      settings: { autoInstallPeers: true, peersSuffixMaxLength: 1000 },
      importers: { ".": { dependencies: { os: { specifier: "^0.1.0", version: "0.1.0" } } }, os: { dependencies: { a: { specifier: "1", version: "1.0.0" } } } },
      packages: { "@s/n@1.0.0": { resolution: { integrity: INTEGRITY(1) }, engines: { node: ">=18" }, cpu: ["x64", "arm64"], os: ["linux"], libc: [] } },
      snapshots: { "@s/n@1.0.0": {}, "x@1.0.0": { transitivePeerDependencies: ["a", "b c"], optional: true } },
      overrides: { "a>b": "1", d: "tab\there é A \u{1F600}", e: "npm:f@1", g: "a,b]}", h: "it''s", i: "-", j: null, k: null }
    });
  });
  it("blokktekst med alle avslutningsformer, innrykksindikator og tomme linjer", () => {
    const text = ["a:", "  clip: |", "    one", "", "    two", "", "  strip: |-", "    one", "    two", "  keep: |+", "    one", "", "  lead: |2", "      indented", "    next", "  empty: |-", "  last: |", "    end"].join("\n");
    expect(parse(text).a).toEqual({ clip: "one\n\ntwo\n", strip: "one\ntwo", keep: "one\n\n", lead: "  indented\nnext\n", empty: "", last: "end\n" });
  });
  it("eksplisitte nøkler (over 1024 tegn) og kompakte mappinger i lister", () => {
    const long = `p@1.0.0(${"q@1.0.0".repeat(200)})`;
    const text = ["snapshots:", "", `  ? ${long}`, "  : dependencies:", "      a: 1.0.0", "", `  ? ${long}x`, "  : {}", "", `  ? '${long}y'`, "  :", "    optional: true", "", "packages:", "", "  v@1.0.0:", "    resolution:", "      type: variations", "      variants:", "        - resolution:", "            type: binary", "          targets:", "            - os: linux", "              cpu: x64", ""].join("\n");
    expect(parse(text)).toEqual({
      snapshots: { [long]: { dependencies: { a: "1.0.0" } }, [`${long}x`]: {}, [`${long}y`]: { optional: true } },
      packages: { "v@1.0.0": { resolution: { type: "variations", variants: [{ resolution: { type: "binary" }, targets: [{ os: "linux", cpu: "x64" }] }] } } }
    });
  });
  it("CRLF og ett ledende BOM godtas og endrer ikke innholdet", () => {
    expect(parse(`\uFEFF${BASE.replace(/\n/g, "\r\n")}`)).toEqual(parse(BASE));
  });
  it("repoets egen pnpm-lock.yaml leses, med en pakke per resolution-linje", () => {
    const text = repoText("pnpm-lock.yaml");
    const lock = parseLockfile(text);
    expect(lock.packages.size).toBe(text.split("\n").filter((l) => l.startsWith("    resolution:")).length);
    expect(lock.packages.size).toBeGreaterThan(100);
    expect(lock.snapshots.size).toBeGreaterThanOrEqual(lock.packages.size);
    expect(lock.importers.size).toBeGreaterThan(20);
  });
});

describe("parseLockYaml: alt annet avvises (aldri en delvis lesning)", () => {
  const CASES = [
    ["kommentarlinje", () => inPackages("# c\n")],
    ["kommentar etter verdi", () => BASE.replace("  autoInstallPeers: true", "  autoInstallPeers: true # c")],
    ["kommentar i kolonne 0 foran nye oppføringer", () => inPackages(`${entry("b@1.0.0")}# c\n${entry("c@1.0.0")}`)],
    ["kommentar med tabulator", () => inPackages("\t# c\n")],
    ["tabulator i innrykk", () => inPackages("\tb@1.0.0:\n")],
    ["mellomrom til slutt på toppnøkkelen", () => BASE.replace("packages:\n", "packages: \n")],
    ["kommentar etter toppnøkkelen", () => BASE.replace("packages:\n", "packages: # c\n")],
    ["sitert toppnøkkel", () => BASE.replace("packages:\n", '"packages":\n')],
    ["mellomrom før kolon", () => BASE.replace("packages:\n", "packages :\n")],
    ["merge-nøkkel", () => inPackages("  <<: {b: 1}\n\n")],
    ["sitert merge-nøkkel", () => inPackages("  '<<': {b: 1}\n\n")],
    ["prototype-nøkkel", () => inPackages("  __proto__: {b: 1}\n\n")],
    ["anker", () => BASE.replace("  autoInstallPeers: true", "  autoInstallPeers: &x true")],
    ["alias", () => BASE.replace("  autoInstallPeers: true", "  autoInstallPeers: *x")],
    ["tagg", () => BASE.replace("  autoInstallPeers: true", "  autoInstallPeers: !!str true")],
    ["dokumentskille foran", () => `---\n${BASE}`],
    ["andre dokument", () => `${BASE}\n---\nlockfileVersion: '9.0'\n`],
    ["dokumentslutt", () => `${BASE}\n...\n`],
    ["direktiv", () => `%YAML 1.2\n${BASE}`],
    ["duplisert toppnøkkel", () => `${BASE}\npackages:\n\n${entry("z@1.0.0")}`],
    ["duplisert pakkenøkkel", () => inPackages(entry("a@1.0.0"))],
    ["duplisert flow-nøkkel", () => BASE.replace("engines: {node: '>=18'}", "engines: {node: x, node: y}")],
    ["NUL", () => BASE.replace("zod", "z\u0000d")],
    ["vertikal tabulator", () => BASE.replace("zod", "z\u000bd")],
    ["ensom CR", () => BASE.replace("settings:\n", "settings:\r")],
    ["CR til slutt i filen", () => `${BASE}x: 1\r`],
    ["U+2028", () => BASE.replace("settings:\n", "settings:\u2028\n")],
    ["U+2029", () => BASE.replace("zod", "z\u2029d")],
    ["U+0085", () => BASE.replace("zod", "z\u0085d")],
    ["BOM midt i filen", () => BASE.replace("packages:", "\uFEFFpackages:")],
    ["to ledende BOM", () => `\uFEFF\uFEFF${BASE}`],
    ["løs surrogat", () => BASE.replace("zod", "z\uD800d")],
    ["foldet blokk", () => afterLine("  autoInstallPeers: true", "  note: >\n    x\n")],
    ["blokk med dypere første linje enn innrykket", () => afterLine("  autoInstallPeers: true", "  note: |\n      x\n")],
    ["blokk med bare mellomrom foran innholdet", () => afterLine("  autoInstallPeers: true", "  note: |\n        \n    x\n")],
    ["blokk med grunnere innhold", () => afterLine("  autoInstallPeers: true", "  note: |\n   x\n")],
    ["ukjent blokkhode", () => afterLine("  autoInstallPeers: true", "  note: |4\n      x\n")],
    ["flettemarkører", () => inPackages(`<<<<<<< HEAD\n${entry("b@1.0.0")}=======\n${entry("c@1.0.0")}>>>>>>> x\n`)],
    ["desimaltall uten anførselstegn", () => BASE.replace("lockfileVersion: '9.0'", "lockfileVersion: 9.0")],
    ["dato uten anførselstegn", () => BASE.replace("  autoInstallPeers: true", "  autoInstallPeers: 2020-01-01")],
    ["Ja/nei i annen skrivemåte", () => BASE.replace("  autoInstallPeers: true", "  autoInstallPeers: True")],
    ["tvetydig nøkkel", () => inPackages("  1.5: x\n\n")],
    ["feil innrykk", () => inPackages("   b@1.0.0:\n")],
    ["for dypt innrykk", () => inPackages("      b: 1\n")],
    ["dypere innrykk etter en nøkkel som alt har sin verdi", () => inPackages("  b@1.0.0: {resolution: {integrity: x}}\n      c: 1\n")],
    ["en liste med en linje uten bindestrek", () => inPackages("  b@1.0.0:\n    transitivePeerDependencies:\n      - x\n      xxvalue\n\n")],
    ["liste der det skal være mapping", () => inPackages("  - b\n")],
    ["ulovlig kolon uten mellomrom", () => inPackages("  b@1.0.0:x\n\n")],
    ["ulukket sitat", () => inPackages("  'b@1.0.0:\n\n")],
    ["tekst etter flow", () => BASE.replace("engines: {node: '>=18'}", "engines: {node: '>=18'} x")],
    ["flow uten mellomrom etter komma", () => BASE.replace("engines: {node: '>=18'}", "engines: {node: x,npm: y}")],
    ["ukjent escape", () => BASE.replace("  autoInstallPeers: true", '  autoInstallPeers: "\\q"')],
    ["tom verdi", () => inPackages("  b@1.0.0:\n\n")],
    ["eksplisitt nøkkel uten verdi", () => inPackages("  ? b@1.0.0\n\n")],
    ["for dyp nøsting", () => inPackages(`  b@1.0.0: ${"{a: ".repeat(40)}1${"}".repeat(40)}\n\n`)]
  ];
  it.each(CASES)("%s", (_name, make) => {
    const text = make();
    expect(text, "varianten må faktisk endre filen").not.toBe(BASE);
    expect(() => parseLockYaml(text)).toThrow(SupplyFilesError);
  });
  it("feilmeldingen viser linjenummeret og ikke innholdet", () => {
    let message = "";
    try { parseLockYaml(inPackages("# SENTINEL-verdi\n")); } catch (err) { message = err.message; }
    expect(message).toMatch(/linje \d+/);
    expect(message).not.toContain("SENTINEL");
  });
});

describe("parseLockfile: bare det pnpm skriver i hver del", () => {
  const lock = (mutate) => () => parseLockfile(mutate(BASE));
  const snap = (body) => lock((t) => t.replace("  a@1.0.0: {}\n", body));
  it("ukjent toppnøkkel, manglende eller feil versjon", () => {
    expect(lock((t) => `${t}\nextra: x\n`)).toThrow("ukjent toppnøkkel");
    expect(() => parseLockfile("importers: {}\n")).toThrow("lockfileVersion mangler");
    for (const version of ["6.0", "10.0", "9", "abc"]) expect(() => parseLockfile(`lockfileVersion: '${version}'\n`), version).toThrow("9.x");
    expect(() => parseLockfile("lockfileVersion: 9\n")).toThrow("9.x");
  });
  it("pakkeoppføringer: kjente felt, en resolution og en versjon i nøkkelen", () => {
    expect(lock((t) => t.replace("    engines: {node: '>=18'}\n", "    dependencies:\n      b: 1.0.0\n"))).toThrow("ukjent felt");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0: {}\n\nsnapshots: {}\n")).toThrow("uten resolution");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  noversion: {resolution: {integrity: x}}\n\nsnapshots: {}\n")).toThrow("uten versjon");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0: x\n\nsnapshots: {}\n")).toThrow("ikke en mapping");
    expect(() => parseLockfile("lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0: {resolution: {integrity: x}}\n")).toThrow("uten snapshots");
  });
  it("snapshots: bare pnpm sine felt, og hver snapshot må ha en pakkeoppføring (pnpm slår de to sammen)", () => {
    expect(snap("  a@1.0.0:\n    resolution: {integrity: x}\n")).toThrow("ukjent felt");
    expect(snap("  a@1.0.0:\n    version: 2.0.0\n")).toThrow("ukjent felt");
    expect(snap("  a@1.0.0:\n    name: other\n")).toThrow("ukjent felt");
    expect(snap("  a@1.0.0:\n    id: x\n")).toThrow("«id»");
    expect(snap("  extra@1.0.0: {}\n")).toThrow("ingen oppføring i packages");
    expect(snap("  extra@1.0.0(a@1.0.0): {}\n")).toThrow("ingen oppføring i packages");
    expect(snap("  a@1.0.0(peer@2.0.0(deep@3.0.0))(x@1.0.0): {}\n")).not.toThrow();
    expect(snap("  a@1.0.0(patch_hash=abc)(x@1.0.0): {}\n")).not.toThrow();
    expect(snap("  a@1.0.0:\n    dependencies:\n      b: 1\n")).toThrow("ikke tekst");
  });
  it("importører: kun kjente felt og nøyaktig specifier + version", () => {
    const imp = (from, to) => lock((t) => t.replace(from, to));
    expect(imp("    dependencies:\n", "    extra:\n")).toThrow("ukjent felt");
    expect(imp("        version: 3.25.76\n", "")).toThrow("specifier og version");
    expect(imp("        version: 3.25.76\n", "        version: 3.25.76\n        extra: x\n")).toThrow("specifier og version");
    expect(imp("        version: 3.25.76", "        version: 1")).toThrow("specifier og version");
    expect(imp("    dependencies:\n", "    dependenciesMeta:\n      zod:\n        injected: true\n    publishDirectory: dist\n    dependencies:\n")).not.toThrow();
  });
  it("removeDepSuffix følger pnpm: peer- og patch_hash-suffikset fjernes", () => {
    expect(removeDepSuffix("a@1.0.0")).toBe("a@1.0.0");
    expect(removeDepSuffix("a@1.0.0(b@2.0.0(c@3.0.0))(d@4.0.0)")).toBe("a@1.0.0");
    expect(removeDepSuffix("a@1.0.0(patch_hash=abc)(d@4.0.0)")).toBe("a@1.0.0");
    expect(removeDepSuffix("a@1.0.0)")).toBe("a@1.0.0)");
  });
});

describe("emptyImporterChanges: bare tomme importører lagt til eller fjernet", () => {
  const lock = (extra) => lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }) }, { extra });
  const DEP = "\n    dependencies:\n      zod:\n        specifier: ^3.25.0\n        version: 3.25.76";

  it("returnerer de tilføyde og fjernede", () => {
    expect(emptyImporterChanges(lock(""), lock("\n  m/a: {}"))).toEqual({ added: ["m/a"], removed: [] });
    expect(emptyImporterChanges(lock("\n  m/a: {}"), lock("\n  m/b: {}"))).toEqual({ added: ["m/b"], removed: ["m/a"] });
  });

  it.each([
    ["ingen forskjell", lock("\n  m/a: {}"), lock("\n  m/a: {}")],
    ["ny importør med avhengigheter", lock(""), lock(`\n  m/a:${DEP}`)],
    ["fjernet importør med avhengigheter", lock(`\n  m/a:${DEP}`), lock("")],
    ["en eksisterende importør er endret", lock(`\n  m/a:${DEP}`), lock("\n  m/a: {}\n\n  m/b: {}")],
    ["noe utenfor importørene er endret", lock(""), lock("\n  m/a: {}").replace("autoInstallPeers: true", "autoInstallPeers: false")]
  ])("%s: null", (_name, before, after) => {
    expect(emptyImporterChanges(before, after)).toBeNull();
  });
});

describe("classifyLockEntry: bare `integrity` og en semver-nøkkel er en vanlig registerpakke", () => {
  const entry = (over = {}) => ({ name: "a", version: "1.0.0", resolution: { integrity: "x" }, nameField: null, versionField: null, ...over });
  it("vanlig registerpakke, også med name/version lik nøkkelen", () => {
    expect(classifyLockEntry(entry())).toEqual({ registry: true, reason: "registry" });
    expect(classifyLockEntry(entry({ version: "1.2.3-rc.1" })).registry).toBe(true);
    expect(classifyLockEntry(entry({ nameField: "a", versionField: "1.0.0" })).registry).toBe(true);
  });
  it.each([
    ["tarball, også mot standardregisteret", { resolution: { integrity: "x", tarball: "https://registry.npmjs.org/a/-/a-1.0.0.tgz" } }, "tarball"],
    ["tarball på en annen vert", { resolution: { integrity: "x", tarball: "https://elsewhere.example/a.tgz" } }, "tarball"],
    ["tarball på en annen pakke i standardregisteret", { resolution: { integrity: "x", tarball: "https://registry.npmjs.org/other/-/other-1.0.0.tgz" } }, "tarball"],
    ["git", { resolution: { type: "git", repo: "r", commit: "c" } }, "git"],
    ["commit alene", { resolution: { commit: "c" } }, "git"],
    ["katalog", { resolution: { directory: "../a", type: "directory" } }, "directory"],
    ["path", { resolution: { integrity: "x", path: "p" } }, "directory"],
    ["annen type", { resolution: { type: "binary", integrity: "x" } }, "non_registry_type"],
    ["ukjent resolution-felt", { resolution: { integrity: "x", registry: "https://elsewhere.example/" } }, "unknown_resolution_field"],
    ["uten integritet", { resolution: {} }, "no_integrity"],
    ["tom integritet", { resolution: { integrity: "" } }, "no_integrity"],
    ["URL-versjon", { version: "https://x.example/a.tgz" }, "non_semver_version"],
    ["build-metadata (pnpm henter samme innhold som uten, men nøkkelen er ny)", { version: "1.0.0+b" }, "build_metadata_version"],
    ["build-metadata etter en prerelease", { version: "1.2.3-rc.1+b.5" }, "build_metadata_version"],
    ["annen version i oppføringen", { versionField: "2.0.0" }, "identity_override"],
    ["version med sti i oppføringen", { versionField: "1.0.0/../../b/-/b-1.0.0" }, "identity_override"],
    ["annet name i oppføringen", { nameField: "b" }, "identity_override"],
    ["uvanlig pakkenavn", { name: "@s/../b" }, "unusual_name"],
    ["uleselig resolution", { resolution: null }, "resolution_unparsed"]
  ])("%s", (_name, over, reason) => {
    expect(classifyLockEntry(entry(over))).toEqual({ registry: false, reason });
  });
});

const dirs = new Set([".", "apps/api", "packages/contracts", "modules/core", "tools/x"]);
const workspace = 'packages:\n  - "apps/*"\n  - "packages/*"\n  - "modules/*"\n';
const files = (lockfile, over = {}) => ({ ...EMPTY_SUPPLY_FILES, lockfile, workspace, ...over });
const compare = (before, after, packageDirs = dirs) => compareSupplyFiles(files(before), files(after), { dependencyChangeInPackageJson: true, packageDirs });
const codes = (report) => report.findings.map((f) => f.code);
/** En lockfil med én importør `apps/api` som avhenger av `dep` med denne `version` og `specifier`, pluss ekstra pakker/snapshots. */
const importerLock = (version, { specifier = "^1.0.0", packages = {}, snapshots = "" } = {}) =>
  lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), ...packages }).replace("importers:\n\n", `importers:\n\n  apps/api:\n    dependencies:\n      dep:\n        specifier: ${/^[\w^~]/.test(specifier) ? specifier : `'${specifier}'`}\n        version: ${version}\n\n`) + snapshots;

describe("sammenligning: importørene", () => {
  it.each([
    ["semver", "1.0.0", "^1.0.0"],
    ["semver med peer-suffiks", "1.0.0(react@18.2.0)(x@1.0.0(y@2.0.0))", "^1.0.0"],
    ["erklært alias", "string-width@4.2.3", "npm:string-width@^4.2.0"],
    ["erklært scoped alias med peer", "'@s/n@1.0.0(react@18.2.0)'", "npm:@s/n@^1.0.0"],
    ["link til en arbeidsområdepakke", "link:../../packages/contracts", "workspace:*"],
    ["file til en arbeidsområdepakke", "file:modules/core(react@18.2.0)", "workspace:*"],
    ["link til roten", "link:../..", "workspace:*"]
  ])("lovlig: %s", (_name, version, specifier) => {
    expect(codes(compare(BASE, importerLock(version, { specifier })))).toEqual([]);
  });
  it.each([
    ["link utenfor arbeidsområdet", "link:../../../elsewhere", "link_outside_workspace"],
    ["link til en mappe uten package.json", "link:../../packages/missing", "link_outside_workspace"],
    ["link til en mappe utenfor globene", "link:../../tools/x", "link_outside_workspace"],
    ["absolutt link", "link:/opt/x", "link_outside_workspace"],
    ["absolutt link som ser ut som en arbeidsområdemappe", "link:/../../packages/contracts", "link_outside_workspace"],
    ["link med parentes rett etter en arbeidsområdepakke", "link:../../modules/core(x)", "link_outside_workspace"],
    ["link der parentesen skjuler en sti ut av repoet", "link:../../modules/core(/../../../payload", "link_outside_workspace"],
    ["file utenfor arbeidsområdet", "file:../x", "file_outside_workspace"],
    ["file til en tarball", "file:x.tgz", "file_outside_workspace"],
    ["git", "git+https://git.example/r.git#abc", "not_a_registry_version"],
    ["http", "https://elsewhere.invalid/p.tgz", "not_a_registry_version"],
    ["github-kortform", "github:u/r", "not_a_registry_version"],
    ["URL-pakkenøkkel", "dep@https://elsewhere.invalid/p.tgz", "not_a_registry_version"],
    ["udeklarert alias", "other@1.0.0", "undeclared_alias"],
    ["alias til et annet navn enn specifier oppgir", "evil@1.0.0", "undeclared_alias", "npm:good@^1.0.0"],
    ["alias til et navn som bare begynner likt", "good-evil@1.0.0", "undeclared_alias", "npm:good@^1.0.0"],
    ["specifier begynner likt med målet", "good@1.0.0", "undeclared_alias", "npm:goodness@^1.0.0"]
  ])("eierens oppmerksomhet: %s (verdien skrives aldri)", (_name, version, reason, specifier) => {
    const report = compare(BASE, importerLock(version, specifier === undefined ? {} : { specifier }));
    expect(codes(report)).toEqual(["lockfile_importer_non_registry:apps/api:dep"]);
    expect(report.findings[0].detail).toContain(reason);
    expect(JSON.stringify(report.findings)).not.toContain(version);
  });
  it("en arbeidsområdepakke med parentes i mappenavnet er lovlig når hele stien er den", () => {
    const packageDirs = new Set([...dirs, "modules/group(a)"]);
    expect(codes(compare(BASE, importerLock("link:../../modules/group(a)", { specifier: "workspace:*" }), packageDirs))).toEqual([]);
    expect(codes(compare(BASE, importerLock("link:../../modules/group(b)", { specifier: "workspace:*" }), packageDirs))).toEqual(["lockfile_importer_non_registry:apps/api:dep"]);
  });
  it("kun nye og endrede verdier vurderes; en uendret verdi støyer ikke", () => {
    const git = importerLock("git+https://git.example/r.git#abc");
    expect(codes(compare(git, `${git}\n`))).toEqual([]);
    expect(codes(compare(importerLock("1.0.0"), git))).toEqual(["lockfile_importer_non_registry:apps/api:dep"]);
  });
  it("uten kjente mapper (ingen packageDirs) regnes ingen link/file som lovlig", () => {
    expect(codes(compare(BASE, importerLock("link:../../packages/contracts"), new Set()))).toEqual(["lockfile_importer_non_registry:apps/api:dep"]);
  });
  it("repoets egne link:-oppføringer er alle lovlige, og repoets egen lockfil gir ingen funn ut over «ny» (navnelikhet for seg: den dekkes under)", () => {
    const real = repoText("pnpm-lock.yaml");
    const packageDirs = new Set([".", ...["apps", "packages", "modules"].flatMap((top) => readdirSync(new URL(top, ROOT)).map((name) => `${top}/${name}`)).filter((dir) => existsSync(new URL(`${dir}/package.json`, ROOT)))]);
    const links = [...parseLockfile(real).importers.values()].flat().filter((d) => d.version.startsWith("link:"));
    expect(links.length).toBeGreaterThan(100);
    const before = { ...EMPTY_SUPPLY_FILES, workspace: repoText("pnpm-workspace.yaml") };
    const report = compareSupplyFiles(before, { ...before, lockfile: real }, { dependencyChangeInPackageJson: true, packageDirs });
    expect(codes(report).filter((code) => !code.startsWith("lockfile_lookalike_name:"))).toEqual(["lockfile_added"]);
  });
});

describe("sammenligning: pakker og snapshots", () => {
  it("en eksisterende pakke som får et version-felt flagges selv med lik integritet", () => {
    const after = BASE.replace("  a@1.0.0:\n    resolution:", "  a@1.0.0:\n    version: 2.0.0\n    resolution:");
    expect(codes(compare(BASE, after))).toEqual(["lockfile_non_registry_resolution:a@1.0.0"]);
  });
  it("en blokkform av variations-resolution er ikke en registerpakke, og en endret variant oppdages", () => {
    const variations = (url) => lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }) }).replace("packages:\n\n", `packages:\n\n  n@1.0.0:\n    resolution:\n      type: variations\n      variants:\n        - resolution:\n            url: ${url}\n\n`);
    expect(codes(compare(BASE, variations("https://a.invalid/x")))).toEqual(["lockfile_non_registry_resolution:n@1.0.0"]);
    expect(codes(compare(variations("https://a.invalid/x"), variations("https://b.invalid/x")))).toEqual(["lockfile_non_registry_resolution:n@1.0.0"]);
  });
  const snapshotLock = (value, name = "dep", extra = {}) => lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "a@1.0.0": res({ integrity: INTEGRITY(2) }), ...extra }).replace("  a@1.0.0: {}\n", `  a@1.0.0:\n    dependencies:\n      ${name}: ${value}\n`);
  it("en eksisterende snapshot som får et annet pakkenavn bak en avhengighet flagges; versjonsbytte gjør ikke", () => {
    expect(codes(compare(snapshotLock("1.0.0"), snapshotLock("1.0.1")))).toEqual([]);
    expect(codes(compare(snapshotLock("1.0.0"), snapshotLock("other@1.0.0")))).toEqual(["lockfile_snapshot_redirect:a@1.0.0:dep"]);
    expect(codes(compare(snapshotLock("x@1.0.0"), snapshotLock("x@1.0.1")))).toEqual([]);
    expect(codes(compare(snapshotLock("x@1.0.0"), snapshotLock("y@1.0.0")))).toEqual(["lockfile_snapshot_redirect:a@1.0.0:dep"]);
    expect(codes(compare(snapshotLock("1.0.0"), snapshotLock("other@1.0.0", "new-one")))).toEqual(["lockfile_snapshot_redirect:a@1.0.0:new-one"]);
  });
  it("også en NY snapshot-oppføring flagges når den peker på en mappe eller URL utenfor arbeidsområdet", () => {
    const fresh = (value) => snapshotLock("1.0.0", "dep", { "b@1.0.0": res({ integrity: INTEGRITY(3) }) }).replace("  b@1.0.0: {}\n", `  b@1.0.0:\n    dependencies:\n      dep: ${value}\n`);
    for (const value of ["link:../evil", "link:/etc/x", "link:vendor/x", "file:vendor/x", "'https://host.invalid/x.tgz'", "git+https://host.invalid/x.git", "link:packages/contracts(x)", "link:packages/contracts(/../../payload"]) {
      expect(codes(compare(snapshotLock("1.0.0"), fresh(value))), value).toEqual(["lockfile_snapshot_redirect:b@1.0.0:dep"]);
      expect(codes(compare(null, fresh(value))), `ny lockfil: ${value}`).toContain("lockfile_snapshot_redirect:b@1.0.0:dep");
    }
    for (const value of ["link:packages/contracts", "1.2.3"]) expect(codes(compare(snapshotLock("1.0.0"), fresh(value))), value).toEqual([]);
    expect(codes(compare(fresh("link:vendor/x"), fresh("link:vendor/x")))).toEqual([]);
  });
});

describe("sammenligning: en uendret pakkeversjon får ikke nye avhengigheter, og aliaser må finnes fra før", () => {
  const I = res({ integrity: INTEGRITY(7) });
  /** `pkgs` = pakkenøkler, `snaps` = { snapshot-nøkkel: { avhengighet: verdi } }, `peers` = { pakkenøkkel: { felt: [navn] } }. */
  function lockWith(pkgs, snaps, peers = {}) {
    let text = lockText(Object.fromEntries(pkgs.map((key) => [key, I])));
    for (const [key, fields] of Object.entries(peers)) {
      const anchor = `  ${key}:\n    resolution: ${I}\n`;
      const extra = Object.entries(fields).map(([field, names]) => `    ${field}:\n${names.map((n) => `      ${n}: ${field === "peerDependencies" ? "'*'" : "{optional: true}"}\n`).join("")}`).join("");
      expect(text).toContain(anchor);
      text = text.replace(anchor, `${anchor}${extra}`);
    }
    const body = Object.entries(snaps).map(([key, deps]) => {
      const rows = Object.entries(deps);
      return rows.length === 0 ? `  ${key}: {}\n` : `  ${key}:\n    dependencies:\n${rows.map(([n, v]) => `      ${n}: ${v}\n`).join("")}`;
    }).join("\n");
    return `${text.slice(0, text.indexOf("snapshots:\n"))}snapshots:\n\n${body}`;
  }
  const PKGS = ["zod@3.25.76", "a@1.0.0", "b@1.0.0"];
  const base = (snaps = {}, peers = {}) => lockWith(PKGS, { "zod@3.25.76": {}, "a@1.0.0": {}, "b@1.0.0": {}, ...snaps }, peers);
  const added = (key, name) => `lockfile_snapshot_dependency_added:${key}:${name}`;
  const redirect = (key, name) => `lockfile_snapshot_redirect:${key}:${name}`;

  it("en eksisterende snapshot får et nytt avhengighetsnavn (også via optionalDependencies)", () => {
    const after = base({ "a@1.0.0": { b: "1.0.0" } });
    expect(codes(compare(base(), after))).toEqual([added("a@1.0.0", "b")]);
    expect(codes(compare(base(), after.replace("  a@1.0.0:\n    dependencies:\n", "  a@1.0.0:\n    optionalDependencies:\n")))).toEqual([added("a@1.0.0", "b")]);
  });
  it("en ny nøkkel `navn@versjon+metadata` (samme innhold i registeret, med en plantet avhengighet) flagges", () => {
    const after = lockWith([...PKGS, "a@1.0.0+b", "c@1.0.0"], { "zod@3.25.76": {}, "a@1.0.0": {}, "a@1.0.0+b": { c: "1.0.0" }, "b@1.0.0": {}, "c@1.0.0": {} });
    expect(codes(compare(base(), after))).toEqual(["lockfile_non_registry_resolution:a@1.0.0+b"]);
    expect(compare(base(), after).findings[0].detail).toContain("build_metadata_version");
    expect(codes(compare(after, `${after}\n`))).toEqual([]);
  });
  it("nye peers i en uendret pakkeversjon flagges (ellers: først et oppdiktet peer, så avhengigheten i neste PR); gamle, fjernede og nye versjoner gjør ikke", () => {
    for (const field of ["peerDependencies", "peerDependenciesMeta"]) {
      const forged = base({}, { "a@1.0.0": { [field]: ["b"] } });
      expect(codes(compare(base(), forged)), field).toEqual(["lockfile_peers_added:a@1.0.0"]);
      expect(compare(base(), forged).findings[0]).toMatchObject({ severity: "owner_review" });
      expect(compare(base(), forged).findings[0].detail).toContain('"b"');
      // steg 2 alene (peeret er alt i basen): ikke synlig her, men steg 1 krevde eierens oppmerksomhet
      expect(codes(compare(forged, base({ "a@1.0.0": { b: "1.0.0" } }, { "a@1.0.0": { [field]: ["b"] } })))).toEqual([]);
      expect(codes(compare(forged, forged)), field).toEqual([]);
      expect(codes(compare(forged, base())), `fjernet: ${field}`).toEqual([]);
    }
    const more = base({}, { "a@1.0.0": { peerDependencies: ["b", "c0", "c1", "c2", "c3", "c4", "c5"], peerDependenciesMeta: ["b"] } });
    const [finding] = compare(base(), more).findings;
    expect(finding.detail).toContain('"b", "c0", "c1", "c2", "c3" (og 2 til)');
    expect(finding.detail).not.toContain('"c4"');
    const detailFor = (peers) => compare(base(), base({}, { "a@1.0.0": { peerDependencies: peers } })).findings[0].detail;
    expect(detailFor(["b", "c0", "c1", "c2", "c3", "c4"])).toContain('"c3" (og 1 til)');
    expect(detailFor(["b", "c0", "c1", "c2", "c3"])).not.toContain("(og");
    expect(codes(compare(base(), lockWith([...PKGS, "a@2.0.0"], { "zod@3.25.76": {}, "a@1.0.0": {}, "a@2.0.0": {}, "b@1.0.0": {} }, { "a@2.0.0": { peerDependencies: ["b"] } })))).toEqual([]);
  });
  it("en ny snapshot-nøkkel (oppdiktet peer-suffiks) for en uendret pakkeversjon får et nytt avhengighetsnavn", () => {
    const after = lockWith(PKGS, { "zod@3.25.76": {}, "a@1.0.0(b@1.0.0)": { b: "1.0.0" }, "b@1.0.0": {} });
    expect(codes(compare(base(), after))).toEqual([added("a@1.0.0(b@1.0.0)", "b")]);
  });
  it("funnet sier hva som skjedde, uten verdien", () => {
    const [finding] = compare(base(), base({ "a@1.0.0": { b: "1.0.0" } })).findings;
    expect(finding.severity).toBe("owner_review");
    expect(finding.detail).toContain("b");
    expect(finding.detail).toContain("a@1.0.0");
    expect(finding.detail).not.toContain("1.0.0(");
  });
  it("oppgitte peers (begge feltene) kan få en verdi; en peer som bare oppgis i HEAD-fila teller ikke", () => {
    const after = (peers) => lockWith(PKGS, { "zod@3.25.76": {}, "a@1.0.0(b@1.0.0)": { b: "1.0.0" }, "b@1.0.0": {} }, peers);
    for (const field of ["peerDependencies", "peerDependenciesMeta"]) {
      const peers = { "a@1.0.0": { [field]: ["b"] } };
      expect(codes(compare(base({}, peers), after(peers))), field).toEqual([]);
      expect(codes(compare(base(), after(peers))), `kun i head: ${field}`).toEqual(["lockfile_peers_added:a@1.0.0", added("a@1.0.0(b@1.0.0)", "b")]);
    }
  });
  it("versjonsbytte av en avhengighet, og et navn en annen snapshot av samme versjon alt hadde, er ikke nye", () => {
    expect(codes(compare(base({ "a@1.0.0": { b: "1.0.0" } }), base({ "a@1.0.0": { b: "1.0.1" } })))).toEqual([]);
    const before = base({ "a@1.0.0(zod@3.25.76)": { b: "1.0.0" } });
    const after = base({ "a@1.0.0(zod@3.25.76)": { b: "1.0.0" }, "a@1.0.0(x@1.0.0)": { b: "1.0.0" } });
    expect(codes(compare(before, after))).toEqual([]);
  });
  it("en NY pakkeversjon får sine avhengigheter uten funn (kan ikke kontrolleres uten registerdata)", () => {
    const after = lockWith([...PKGS, "a@2.0.0", "c@1.0.0"], { "zod@3.25.76": {}, "a@1.0.0": {}, "b@1.0.0": {}, "a@2.0.0": { b: "1.0.0", c: "1.0.0" }, "c@1.0.0": {} });
    expect(codes(compare(base(), after))).toEqual([]);
  });
  it("uten en lockfil i basen er det ingen «ny avhengighet»-funn (alt er nytt)", () => {
    expect(codes(compare(null, base({ "a@1.0.0": { b: "1.0.0" } })))).toEqual(["lockfile_added"]);
  });
  it("et nytt alias flagges, også i snapshoten til en ny pakkeversjon; et alias som fantes fra før gjør ikke", () => {
    const upgraded = (value) => lockWith([...PKGS, "a@2.0.0"], { "zod@3.25.76": {}, "a@1.0.0": {}, "b@1.0.0": {}, "a@2.0.0": { helper: value } });
    expect(codes(compare(base(), upgraded("b@1.0.0")))).toEqual([redirect("a@2.0.0", "helper")]);
    const known = base({ "b@1.0.0": { helper: "zod@3.25.76" } });
    const reused = lockWith([...PKGS, "a@2.0.0"], { "zod@3.25.76": {}, "a@1.0.0": {}, "b@1.0.0": { helper: "zod@3.25.76" }, "a@2.0.0": { helper: "zod@3.25.76" } });
    expect(codes(compare(known, reused))).toEqual([]);
    const otherTarget = reused.replace("  a@2.0.0:\n    dependencies:\n      helper: zod@3.25.76", "  a@2.0.0:\n    dependencies:\n      helper: b@1.0.0");
    expect(codes(compare(known, otherTarget))).toEqual([redirect("a@2.0.0", "helper")]);
  });
  it("alias `x-cjs -> x` er ikke en omdirigering (vanlig i oppgraderinger), men et nytt navn i en uendret versjon er fortsatt en ny avhengighet; omvendt retning flagges", () => {
    const names = [...PKGS, "a@2.0.0", "string-width@4.2.3"];
    const snaps = (a2, a1 = {}) => ({ "zod@3.25.76": {}, "a@1.0.0": a1, "b@1.0.0": {}, "a@2.0.0": a2, "string-width@4.2.3": {} });
    expect(codes(compare(base(), lockWith(names, snaps({ "string-width-cjs": "string-width@4.2.3" }))))).toEqual([]);
    // Eksisterende snapshot-oppføring som får aliaset: ingen omdirigering, men ny avhengighet i en uendret versjon.
    expect(codes(compare(base(), lockWith(names, snaps({}, { "string-width-cjs": "string-width@4.2.3" }))))).toEqual([added("a@1.0.0", "string-width-cjs")]);
    // Navnet er ikke målet + `-cjs`: fortsatt en omdirigering.
    expect(codes(compare(base(), lockWith(names, snaps({ "zod-cjs": "string-width@4.2.3" }))))).toEqual([redirect("a@2.0.0", "zod-cjs")]);
    // En oppføring som fantes som egen pakke `x-cjs` og nå løses til `x` er en endring av hva som installeres, og flagges.
    const real = lockWith([...names, "string-width-cjs@1.0.0"], { ...snaps({}, { "string-width-cjs": "1.0.0" }), "string-width-cjs@1.0.0": {} });
    const swapped = lockWith([...names, "string-width-cjs@1.0.0"], { ...snaps({}, { "string-width-cjs": "string-width@4.2.3" }), "string-width-cjs@1.0.0": {} });
    expect(codes(compare(real, swapped))).toEqual([redirect("a@1.0.0", "string-width-cjs")]);
    // Samme utbytting gjemt i en NY snapshot-nøkkel (oppdiktet peer-suffiks) for en uendret versjon, eller i en ny versjon, flagges også.
    const realPkgs = [...names, "string-width-cjs@1.0.0"];
    const forged = lockWith(realPkgs, { ...snaps({}), "a@1.0.0(x@1.0.0)": { "string-width-cjs": "string-width@4.2.3" }, "string-width-cjs@1.0.0": {} });
    expect(codes(compare(real, forged))).toEqual([redirect("a@1.0.0(x@1.0.0)", "string-width-cjs")]);
    const upgraded = lockWith(realPkgs, { ...snaps({ "string-width-cjs": "string-width@4.2.3" }, { "string-width-cjs": "1.0.0" }), "string-width-cjs@1.0.0": {} });
    expect(codes(compare(real, upgraded))).toEqual([redirect("a@2.0.0", "string-width-cjs")]);
    // Et navn versjonen alt hadde som alias til noe ANNET, kan heller ikke stille byttes til `x`.
    const otherAlias = lockWith(names, snaps({}, { "string-width-cjs": "zod@3.25.76" }));
    const retargeted = lockWith(names, { ...snaps({}, { "string-width-cjs": "zod@3.25.76" }), "a@1.0.0(x@1.0.0)": { "string-width-cjs": "string-width@4.2.3" } });
    expect(codes(compare(otherAlias, retargeted))).toEqual([redirect("a@1.0.0(x@1.0.0)", "string-width-cjs")]);
  });
  it("et kjent navn i en uendret pakkeversjon kan ikke få et nytt alias eller en ny arbeidsområdelenke i en ny nøkkel", () => {
    const before = base({ "a@1.0.0": { b: "1.0.0" } });
    for (const value of ["zod@3.25.76", "link:packages/contracts"]) {
      const after = base({ "a@1.0.0": { b: "1.0.0" }, "a@1.0.0(x@1.0.0)": { b: value } });
      expect(codes(compare(before, after)), value).toEqual([redirect("a@1.0.0(x@1.0.0)", "b")]);
    }
  });
  it("en lenke versjonen alt hadde i en annen snapshot, gjenbrukt i en ny nøkkel, er ikke ny", () => {
    const before = base({ "a@1.0.0": { b: "link:packages/contracts" } });
    const after = base({ "a@1.0.0": { b: "link:packages/contracts" }, "a@1.0.0(x@1.0.0)": { b: "link:packages/contracts" } });
    expect(codes(compare(before, after))).toEqual([]);
  });
  it("en oppgitt peer kan oppfylles av en arbeidsområdepakke, men ikke av et alias", () => {
    const peers = { "a@1.0.0": { peerDependencies: ["b"] } };
    const withPeer = (value) => lockWith(PKGS, { "zod@3.25.76": {}, "a@1.0.0(x@1.0.0)": { b: value }, "b@1.0.0": {} }, peers);
    expect(codes(compare(base({}, peers), withPeer("link:packages/contracts")))).toEqual([]);
    expect(codes(compare(base({}, peers), withPeer("zod@3.25.76")))).toEqual([redirect("a@1.0.0(x@1.0.0)", "b")]);
  });
});

describe("sammenligning: nye pakkenavn i lockfilen sjekkes for navnelikhet", () => {
  const lock = (...keys) => lockText(Object.fromEntries(["zod@3.25.76", ...keys].map((key) => [key, res({ integrity: INTEGRITY(1) })])));
  it("et nytt navn som ligner på en populær pakke flagges én gang, også i to versjoner", () => {
    const report = compare(lock(), lock("lodahs@1.0.0", "lodahs@2.0.0"));
    expect(codes(report)).toEqual(["lockfile_lookalike_name:lodahs"]);
    expect(report.findings[0].severity).toBe("owner_review");
    expect(report.findings[0].detail).toContain("lodash");
    expect(codes(compare(lock(), lock("'@evil/lodash@1.0.0'")))).toEqual(["lockfile_lookalike_name:@evil/lodash"]);
  });
  it("en ny versjon av et navn som fantes fra før, og vanlige navn, flagges ikke", () => {
    expect(codes(compare(lock("lodahs@1.0.0"), lock("lodahs@2.0.0")))).toEqual([]);
    expect(codes(compare(lock(), lock("lodash@4.17.21", "left-pad@1.3.0", "'@types/lodash@4.0.0'")))).toEqual([]);
  });
});

describe("workspaceMatcher", () => {
  const all = new Set([".", "apps/api", "apps/api/sub", "a/b/c", "packages/test-util", "other"]);
  const match = (yaml) => [...all].filter(workspaceMatcher(yaml, all));
  it("glober, `**` og negasjon; roten med package.json er alltid med", () => {
    expect(match("packages:\n  - 'apps/*'\n")).toEqual([".", "apps/api"]);
    expect(match('packages:\n  - "apps/**"\n')).toEqual([".", "apps/api", "apps/api/sub"]);
    expect(match("packages:\n  - 'a/**/c'\n")).toEqual([".", "a/b/c"]);
    expect(match("packages:\n  - '**'\n  - '!**/test-util'\n  - '!a/**'\n")).toEqual([".", "apps/api", "apps/api/sub", "other"]);
    expect(match("packages:\n  - packages/test-*  # kommentar\n")).toEqual([".", "packages/test-util"]);
  });
  it.each([["ingen liste", null], ["flow-liste", "packages: [apps/*]\n"], ["brace-glob", "packages:\n  - 'apps/{a,b}'\n"], ["negasjon vi ikke forstår", "packages:\n  - 'apps/*'\n  - '!apps/[x]'\n"], ["annet enn en listelinje", "packages:\n  - apps/*\n  more: x\n"]])("%s gir ingen treff utover roten", (_n, yaml) => {
    expect(match(yaml)).toEqual(["."]);
  });
});

describe("WORKSPACE-fixturen matcher det repoet bruker", () => {
  it("fixturen og den ekte filen har samme glober", () => {
    for (const glob of ["apps/*", "packages/*", "modules/*"]) {
      expect(WORKSPACE).toContain(glob);
      expect(repoText("pnpm-workspace.yaml")).toContain(glob);
    }
  });
});
