import { describe, expect, it } from "vitest";
import { EMPTY_SUPPLY_FILES, NPMRC_CREDENTIAL_KEYS, SupplyFilesError, comparePackageManagers, compareSupplyFiles, npmrcLines, shortList, workspaceSections } from "../supply-files.ts";
import { INTEGRITY, WORKSPACE, baseFiles, lockText, res } from "./supply-fixtures.mjs";

/** WP-OPS2b (B4): de rene sammenligningene bak dependency-check. Hver funnklasse har positiv og negativ kontroll; ingen registeroppslag. */
const files = (over = {}) => ({ ...EMPTY_SUPPLY_FILES, lockfile: baseFiles()["pnpm-lock.yaml"], workspace: WORKSPACE, ...over });
const compare = (before, after, dependencyChangeInPackageJson = true) => compareSupplyFiles(files(before), files(after), { dependencyChangeInPackageJson });
const codes = (report) => report.findings.map((f) => f.code);
const lockWith = (packages) => lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), ...packages });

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
      no_integrity: res({})
    };
    for (const [reason, resolution] of Object.entries(cases)) {
      const r = compare({}, { lockfile: lockWith({ "p@1.0.0": resolution }) }, true);
      expect(codes(r), reason).toEqual(["lockfile_non_registry_resolution:p@1.0.0"]);
      expect(r.findings[0]?.detail, reason).toContain(`(${reason})`);
      expect(r.findings[0]?.severity).toBe("owner_review");
    }
  });
  it("ny registerpakke (kun integritet) gir ingen funn; et tarball-felt, også mot standardregisteret, krever eierens oppmerksomhet", () => {
    expect(codes(compare({}, { lockfile: lockWith({ "p@1.0.0": res({ integrity: INTEGRITY(8) }) }) }, true))).toEqual([]);
    const tarball = res({ integrity: INTEGRITY(8), tarball: "https://registry.npmjs.org/p/-/p-1.0.0.tgz" });
    expect(codes(compare({}, { lockfile: lockWith({ "p@1.0.0": tarball }) }, true))).toEqual(["lockfile_non_registry_resolution:p@1.0.0"]);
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
  it("et CRLF-bytte og et ledende BOM er ingen endring, men en kommentar eller mellomrom til slutt kaster", () => {
    const lock = baseFiles()["pnpm-lock.yaml"];
    expect(compare({}, { lockfile: `\uFEFF${lock.replace(/\n/g, "\r\n")}` }, false)).toMatchObject({ findings: [], lockfile_changed: false });
    for (const changed of [`# c\n${lock}`, lock.replace("importers:", "importers: ")]) expect(() => compare({}, { lockfile: changed }, true)).toThrow(SupplyFilesError);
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
  const CREDENTIAL_KEYS = ["_auth", "_authtoken", "_password", "username", "password", "key", "keyfile", "cert", "certfile", "token", "auth", "otp", "tokenhelper"];
  it("listen over legitimasjonsnøkler er nøyaktig den forventede (ingen kan fjernes uten at en test blir rød)", () => {
    expect([...NPMRC_CREDENTIAL_KEYS]).toEqual(CREDENTIAL_KEYS);
  });
  it.each(CREDENTIAL_KEYS)("legitimasjonsnøkkelen %s avvises (også med vert-prefiks, store/små bokstaver, mellomrom, sitater og []-former)", (key) => {
    const forms = [
      `${key}=${SECRET}`, `//h.example/:${key.toUpperCase()} = ${SECRET}`, `  ${key}  =  \${NPM_VAR}`,
      `"${key}"=${SECRET}`, `'${key}'=${SECRET}`, `${key}[]=${SECRET}`, `"//h.example/:${key}"=${SECRET}`, `"${key}[]"=${SECRET}`, `"${key}"[]=${SECRET}`,
      `//h.example/:${key};merk=${SECRET}`, `"\\u00${key.charCodeAt(0).toString(16)}${key.slice(1)}"=${SECRET}`
    ];
    for (const line of forms) {
      const r = compare({}, npmrc(`${line}\n`), true);
      expect(r.findings.filter((f) => f.severity === "rejected"), line).toHaveLength(1);
      expect(JSON.stringify(r), line).not.toContain(SECRET);
    }
  });
  it("legitimasjon i selve nøkkelen (URL uten skjema) og i sitert verdi avvises; vanlige nøkler gjør ikke", () => {
    for (const line of [`//user:pw@r.example/:always-auth=true`, `registry="https://user:pw@r.example/"`, `registry='https://token@r.example/'`]) {
      expect(compare({}, npmrc(`${line}\n`), true).findings.filter((f) => f.severity === "rejected"), line).toHaveLength(1);
    }
    for (const line of [`//registry.npmjs.org/:always-auth=true`, `@scope:registry=https://r.example/`, `"save-exact"=true`, `public-hoist-pattern[]=*eslint*`]) {
      expect(compare({}, npmrc(`${line}\n`), true).findings.filter((f) => f.severity === "rejected"), line).toEqual([]);
    }
  });
  it("legitimasjon gjemt bak JSON-escaping i en sitert verdi avvises (npm leser verdien som JSON)", () => {
    for (const value of [String.raw`"https:\/\/user:pw@r.example/"`, String.raw`"https\u003a\u002f\u002fuser:pw@r.example/"`]) {
      expect(value).not.toContain("://");
      expect(compare({}, npmrc(`registry=${value}\n`), true).findings.filter((f) => f.severity === "rejected"), value).toHaveLength(1);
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

describe("compareSupplyFiles: .yarnrc", () => {
  it("ny eller endret krever eierens oppmerksomhet, fjernet er informasjon, uendret er stille; en yarnrc-endring forklarer ikke en lockfil som er endret alene", () => {
    const a = { ".yarnrc.yml": "yarnPath: ./x.cjs\n" };
    const added = compare({}, { yarnrc: a });
    expect([codes(added), added.findings[0].severity, added.any_change]).toEqual([["yarnrc_added:.yarnrc.yml"], "owner_review", true]);
    const changed = compare({ yarnrc: a }, { yarnrc: { ".yarnrc.yml": "yarnPath: ./y.cjs\n" } });
    expect([codes(changed), changed.findings[0].severity]).toEqual([["yarnrc_changed:.yarnrc.yml"], "owner_review"]);
    expect(compare({ yarnrc: a }, {}).findings).toEqual([expect.objectContaining({ code: "yarnrc_removed:.yarnrc.yml", severity: "info" })]);
    expect(codes(compare({ yarnrc: a }, { yarnrc: a }))).toEqual([]);
    const lockOnly = compare({}, { lockfile: lockWith({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }), yarnrc: a }, false);
    expect(codes(lockOnly)).toEqual(["lockfile_only_change", "yarnrc_added:.yarnrc.yml"]);
  });
});

describe("compareSupplyFiles: .corepack.env, npm-lockfiler og pnpm-filer utenfor roten", () => {
  const ENV = "apps/web/.corepack.env";
  const NPM = "infra/x/package-lock.json";
  const PNPM = "apps/web/pnpm-lock.yaml";
  const KINDS = [["corepackEnv", ENV, "corepack_env"], ["npmLockfiles", NPM, "npm_lockfile"], ["pnpmElsewhere", PNPM, "pnpm_file"]];
  const set = (key, path, text) => ({ [key]: { [path]: text } });
  const BOM = String.fromCharCode(0xfeff);

  it.each(KINDS)("%s: ny og endret krever eierens oppmerksomhet, fjernet er informasjon, uendret er stille", (key, path, kind) => {
    const a = set(key, path, "x=1\n");
    const added = compare({}, a);
    expect([codes(added), added.findings[0].severity, added.findings[0].path, added.any_change]).toEqual([[`${kind}_added:${path}`], "owner_review", path, true]);
    const changed = compare(a, set(key, path, "x=2\n"));
    expect([codes(changed), changed.findings[0].severity]).toEqual([[`${kind}_changed:${path}`], "owner_review"]);
    const removed = compare(a, {});
    expect([codes(removed), removed.findings[0].severity, removed.any_change]).toEqual([[`${kind}_removed:${path}`], "info", true]);
    expect([codes(compare(a, a)), compare(a, a).any_change]).toEqual([[], false]);
  });

  it(".corepack.env sammenlignes som råtekst: CR, BOM og mellomrom til slutt er endringer (parseEnv leser dem annerledes enn en normalisert tekst)", () => {
    for (const [before, after] of [["x=1\n", "x=1\r\n"], ["x=1\n", "x=1 \n"], ["x=1\n", `${BOM}x=1\n`], ["# c\rx=1\n", "# c\nx=1\n"]]) {
      expect(codes(compare(set("corepackEnv", ENV, before), set("corepackEnv", ENV, after))), JSON.stringify(after)).toEqual([`corepack_env_changed:${ENV}`]);
    }
  });

  it("npm-lockfiler og pnpm-filer: kun CRLF og et ledende BOM er ingen endring, et mellomrom til slutt er en", () => {
    for (const [key, path, kind] of KINDS.slice(1)) {
      const same = compare(set(key, path, "{}\n"), set(key, path, `${BOM}{}\r\n`));
      expect([codes(same), same.any_change], kind).toEqual([[], false]);
      expect(codes(compare(set(key, path, "{}\n"), set(key, path, "{} \n"))), kind).toEqual([`${kind}_changed:${path}`]);
    }
  });

  it("ingen av dem forklarer en rot-lockfil endret alene", () => {
    const lock = { lockfile: lockWith({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }) };
    for (const [key, path, kind] of KINDS) {
      expect(codes(compare({}, { ...lock, ...set(key, path, "x\n") }, false)), kind).toEqual(["lockfile_only_change", `${kind}_added:${path}`]);
    }
  });
});

describe("compareSupplyFiles: tomme importører (arbeidsområdepakker uten avhengigheter)", () => {
  const ROOT_LOCK = lockWith({});
  const withImporter = lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }) }, { extra: "\n  modules/a: {}" });
  const manifests = (...dirs) => Object.fromEntries(["package.json", ...dirs.map((d) => `${d}/package.json`)].map((p) => [p, { name: "m" }]));
  const run = (before, after, packageJson) => compareSupplyFiles(files({ lockfile: before }), files({ lockfile: after }), { dependencyChangeInPackageJson: false, packageJson });

  it("ny og fjernet tom importør forklares av sin egen package.json i arbeidsområdet, og bare da", () => {
    expect(codes(run(ROOT_LOCK, withImporter, { before: manifests(), after: manifests("modules/a") }))).toEqual([]);
    expect(codes(run(withImporter, ROOT_LOCK, { before: manifests("modules/a"), after: manifests() }))).toEqual([]);
    for (const [before, after, packageJson] of [
      [ROOT_LOCK, withImporter, undefined],
      [ROOT_LOCK, withImporter, { before: manifests(), after: manifests() }],
      [ROOT_LOCK, withImporter, { before: manifests("modules/a"), after: manifests("modules/a") }],
      [withImporter, ROOT_LOCK, { before: manifests("modules/a"), after: manifests("modules/a") }],
      [withImporter, ROOT_LOCK, { before: manifests(), after: manifests() }]
    ]) expect(codes(run(before, after, packageJson))).toEqual(["lockfile_only_change"]);
  });

  it("ny eller fjernet lockfil er aldri forklart av tomme importører", () => {
    expect(codes(run(null, withImporter, { before: manifests(), after: manifests("modules/a") }))).toEqual(["lockfile_added", "lockfile_only_change"]);
    expect(codes(run(withImporter, null, { before: manifests("modules/a"), after: manifests() }))).toEqual(["lockfile_removed", "lockfile_only_change"]);
  });
});

describe("compareSupplyFiles: innsjekket node_modules", () => {
  it("kun head-siden vurderes: én avvisning per node_modules-mappe, og det teller som en endring", () => {
    const tracked = ["node_modules/a/1.js", "node_modules/b/2.js", "apps/web/node_modules/c/3.js", "src/node_modules_like.js"];
    const r = compare({}, { tracked });
    expect(codes(r)).toEqual(["tracked_node_modules:apps/web/node_modules", "tracked_node_modules:node_modules"]);
    expect(r.findings.map((f) => [f.path, f.severity])).toEqual([["apps/web/node_modules", "rejected"], ["node_modules", "rejected"]]);
    expect(r.any_change).toBe(true);
    const onBaseOnly = compare({ tracked }, {});
    expect([codes(onBaseOnly), onBaseOnly.any_change]).toEqual([[], false]);
  });
});

describe("compareSupplyFiles: binding.gyp", () => {
  const FILE = "apps/web/binding.gyp";
  const gyp = (text = "{}\n") => ({ bindingGyp: { [FILE]: text } });
  const app = (scripts) => ({ "apps/web/package.json": { name: "web", ...(scripts ? { scripts } : {}) } });
  const run = (before, after, packageJson = { before: app(), after: app() }) => compareSupplyFiles(files(before), files(after), { dependencyChangeInPackageJson: true, packageJson });

  it("ny og endret krever eierens oppmerksomhet, fjernet er informasjon, uendret er stille; alt unntatt uendret er en endring", () => {
    const added = run({}, gyp());
    expect([codes(added), added.findings[0].severity, added.any_change]).toEqual([[`binding_gyp_added:${FILE}`], "owner_review", true]);
    const changed = run(gyp(), gyp("{ }\n"));
    expect([codes(changed), changed.findings[0].severity]).toEqual([[`binding_gyp_changed:${FILE}`], "owner_review"]);
    const removed = run(gyp(), {});
    expect([codes(removed), removed.findings[0].severity, removed.any_change]).toEqual([[`binding_gyp_removed:${FILE}`], "info", true]);
    const same = run(gyp(), gyp());
    expect([codes(same), same.any_change]).toEqual([[], false]);
  });

  it("uendret fil blir et funn bare når den går fra inaktiv til aktiv (ingen install/preinstall med verdi i pakken)", () => {
    const at = (before, after) => codes(run(gyp(), gyp(), { before, after }));
    expect(at(app({ install: "echo a" }), app())).toEqual([`binding_gyp_activated:${FILE}`]);
    expect(at(app({ preinstall: "echo a" }), app({ preinstall: "" }))).toEqual([`binding_gyp_activated:${FILE}`]);
    expect(at({}, app())).toEqual([`binding_gyp_activated:${FILE}`]);
    expect(at(app(), app())).toEqual([]);
    expect(at(app({ install: "echo a" }), app({ preinstall: "echo b" }))).toEqual([]);
    expect(at(app(), app({ install: "echo a" }))).toEqual([]);
    expect(at(app(), {})).toEqual([]);
    // Uten opplysninger om pakkene regnes ingen som aktiv (bare ny/endret fil gir funn).
    expect(codes(compare(gyp(), gyp()))).toEqual([]);
  });
});

describe("compareSupplyFiles: *.gypi", () => {
  const FILE = "apps/web/common.gypi";
  const gypi = (text = "{}\n") => ({ gypi: { [FILE]: text } });

  it("ny og endret krever eierens oppmerksomhet, fjernet er informasjon, uendret (også bare CRLF/BOM) er stille", () => {
    const added = compare({}, gypi());
    expect([codes(added), added.findings[0].severity, added.findings[0].path, added.any_change]).toEqual([[`gypi_added:${FILE}`], "owner_review", FILE, true]);
    for (const text of ["{ }\n", "{} \n"]) {
      const changed = compare(gypi(), gypi(text));
      expect([codes(changed), changed.findings[0].severity]).toEqual([[`gypi_changed:${FILE}`], "owner_review"]);
    }
    const removed = compare(gypi(), {});
    expect([codes(removed), removed.findings[0].severity, removed.any_change]).toEqual([[`gypi_removed:${FILE}`], "info", true]);
    for (const same of [compare(gypi(), gypi()), compare(gypi("{}\n"), gypi("\uFEFF{}\r\n"))]) expect([codes(same), same.any_change]).toEqual([[], false]);
  });
});

describe("compareSupplyFiles: symlenker", () => {
  const at = (map) => ({ symlinks: map });

  it("ny og omdirigert krever eierens oppmerksomhet, fjernet er informasjon, uendret er stille; lenkemålet gjengis ikke", () => {
    const added = compare({}, at({ "modules/p": "../vendor/p" }));
    expect([codes(added), added.findings[0].severity, added.findings[0].path, added.any_change]).toEqual([["symlink_added:modules/p"], "owner_review", "modules/p", true]);
    const changed = compare(at({ "modules/p": "../vendor/p" }), at({ "modules/p": "../vendor/q" }));
    expect([codes(changed), changed.findings[0].severity]).toEqual([["symlink_changed:modules/p"], "owner_review"]);
    const removed = compare(at({ "modules/p": "../vendor/p" }), {});
    expect([codes(removed), removed.findings[0].severity, removed.any_change]).toEqual([["symlink_removed:modules/p"], "info", true]);
    const same = compare(at({ "modules/p": "../vendor/p" }), at({ "modules/p": "../vendor/p" }));
    expect([codes(same), same.any_change]).toEqual([[], false]);
    expect(JSON.stringify([added, changed])).not.toContain("vendor");
  });

  it("stier som ligner prototype-egenskaper og rekkefølge: hver lenke får sitt funn, sortert, begge veier", () => {
    const after = Object.fromEntries([["z/l", "a"], ["__proto__", "a"], ["constructor", "a"]]);
    expect(codes(compare({}, at(after)))).toEqual(["symlink_added:__proto__", "symlink_added:constructor", "symlink_added:z/l"]);
    expect(codes(compare(at(after), {}))).toEqual(["symlink_removed:__proto__", "symlink_removed:constructor", "symlink_removed:z/l"]);
  });

  it("lenker under node_modules dekkes av node_modules-avvisningen", () => {
    expect(codes(compare({}, at({ "apps/web/node_modules/y": "x" })))).toEqual([]);
  });
});

describe("compareSupplyFiles: git-submoduler", () => {
  it("kun head-siden vurderes: hver submodul er en avvisning, og det teller som en endring", () => {
    const r = compare({}, { gitlinks: ["b/y", "a/x"] });
    expect(r.findings.map((f) => [f.code, f.path, f.severity])).toEqual([["tracked_submodule:a/x", "a/x", "rejected"], ["tracked_submodule:b/y", "b/y", "rejected"]]);
    expect(r.any_change).toBe(true);
    const onBaseOnly = compare({ gitlinks: ["a/x"] }, {});
    expect([codes(onBaseOnly), onBaseOnly.any_change]).toEqual([[], false]);
  });
});

describe("comparePackageManagers: packageManager i package.json", () => {
  const manifest = (value) => ({ name: "x", packageManager: value });
  const run = (before, after) => comparePackageManagers({ "package.json": before }, { "package.json": after });
  const codesFor = (before, after) => run(before, after).map((f) => f.code);
  const hash = (bits, bytes) => `pnpm@9.15.9+sha${bits}.${"ab".repeat(bytes)}`;

  it.each(["pnpm@9.15.9", "pnpm@10.0.0", "pnpm@0.0.1", hash(1, 20), hash(224, 28), hash(256, 32), hash(384, 48), hash(512, 64)])("godtar %s (uendret: ingen funn)", (value) => {
    expect(codesFor(manifest(value), manifest(value))).toEqual([]);
  });

  it.each([
    "pnpm@npm:zz-not-pnpm@1.0.0", "pnpm@https://example.invalid/pnpm.tgz", "pnpm@file:./x.tgz", "pnpm@latest", "pnpm@9", "pnpm@9.15", "pnpm@9.15.9.1", "pnpm@^9.15.9", "pnpm@9.15.9-rc.1", "pnpm@09.15.9",
    "yarn@4.0.0", "npm@10.9.0", "PNPM@9.15.9", "xpnpm@9.15.9", " pnpm@9.15.9", "pnpm@9.15.9 ", "pnpm@9.15.9\n", "pnpm@9.15.9\nyarn@1.0.0", "pnpm@9.15.9+sha512.", "pnpm@9.15.9+sha512.xyz", "pnpm@9.15.9+md5.abcd",
    "pnpm@9.15.9+sha512.abcd#x", "pnpm@9.15.9+sha999.abcd", "pnpm@9.15.9+sha.abcd", "pnpm@9.15.9+https://example.invalid", "", null, 9, true, [["pnpm@9.15.9"]], { name: "pnpm", version: "9.15.9" }
  ])("avviser %j, også når den er uendret", (value) => {
    expect(run(manifest(value), manifest(value)).map((f) => [f.code, f.severity, f.path])).toEqual([["package_manager_invalid:package.json", "rejected", "package.json"]]);
  });

  it("flagger enhver endring mot basen (ny verdi, lagt til, fjernet), i alle package.json; en fil uten feltet gir ingen funn", () => {
    const changed = run(manifest("pnpm@9.15.9"), manifest("pnpm@9.15.8"));
    expect(changed.map((f) => [f.code, f.severity, f.path])).toEqual([["package_manager_changed:package.json", "owner_review", "package.json"]]);
    expect(codesFor({ name: "x" }, manifest("pnpm@9.15.9"))).toEqual(["package_manager_changed:package.json"]);
    expect(codesFor(manifest("pnpm@9.15.9"), { name: "x" })).toEqual(["package_manager_changed:package.json"]);
    expect(codesFor(manifest("pnpm@9.15.9"), manifest(hash(512, 64)))).toEqual(["package_manager_changed:package.json"]);
    expect(codesFor({ name: "x" }, { name: "y" })).toEqual([]);
    expect(codesFor(manifest(null), { name: "x" })).toEqual(["package_manager_changed:package.json"]);
    // to like verdier hver for seg (slik JSON.parse gir dem) er ingen endring, bare en ugyldig verdi
    expect(codesFor(manifest({ version: "9.15.9" }), manifest({ version: "9.15.9" }))).toEqual(["package_manager_invalid:package.json"]);
    // en ny eller slettet pakkefil: samme regler, og stien følger med
    const nested = "modules/a/package.json";
    expect(comparePackageManagers({}, { [nested]: manifest("pnpm@9.15.9") }).map((f) => f.code)).toEqual([`package_manager_changed:${nested}`]);
    expect(comparePackageManagers({ [nested]: manifest("pnpm@9.15.9") }, {}).map((f) => f.code)).toEqual([`package_manager_changed:${nested}`]);
    expect(comparePackageManagers({}, { [nested]: manifest("pnpm@latest") }).map((f) => f.code)).toEqual([`package_manager_invalid:${nested}`, `package_manager_changed:${nested}`]);
  });

  it("detaljen sier hva som skjedde og gjengir aldri verdien (en URL kan inneholde legitimasjon)", () => {
    const url = ["pnpm@https://", "user:not-a-secret", "@", "example.invalid/p.tgz"].join("");
    const findings = run(manifest("pnpm@9.15.9"), manifest(url));
    expect(findings.map((f) => f.detail)).toEqual([expect.stringContaining("pnpm@X.Y.Z"), "packageManager er endret"]);
    expect(run({ name: "x" }, manifest("pnpm@9.15.9")).map((f) => f.detail)).toEqual(["packageManager er lagt til"]);
    expect(run(manifest("pnpm@9.15.9"), { name: "x" }).map((f) => f.detail)).toEqual(["packageManager er fjernet"]);
    expect(JSON.stringify(findings)).not.toContain("example.invalid");
  });

  it("et package.json som ikke er et objekt gir ingen funn her (package.json-kontrollen avviser formen)", () => {
    expect(codesFor(null, "pnpm@latest")).toEqual([]);
    expect(codesFor([], 5)).toEqual([]);
  });
});

describe("shortList", () => {
  it("avkorter lange lister", () => {
    expect(shortList(["a", "b"])).toBe("a, b");
    expect(shortList(Array.from({ length: 5 }, (_, i) => `p${i}`), 2)).toBe("p0, p1 ... og 3 til");
  });
});
