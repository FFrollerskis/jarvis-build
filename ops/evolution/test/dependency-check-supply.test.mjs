import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { INTEGRITY, WORKSPACE, baseFiles, commitAll, gitRepo, lockText, pkg, res, write } from "./supply-fixtures.mjs";

// Hvilepunkt mellom testene: vitest sender testoppdateringer til hovedprosessen over RPC med en frist på 60 s. Denne filen kjører synkrone `spawnSync`-kall back-til-back (72 s under last); over 60 s i ett strekk får
// event-loopen aldri svaret, og vitest melder «Timeout calling "onTaskUpdate"» som uhåndtert feil (exit 1 selv om alle testene består). Ett løkke-tikk før hver test bryter kjeden (samme grep som i `ops/acceptance/test`).
beforeEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
});

/**
 * WP-OPS2b (B4): hver funnklasse for lockfil, workspace-fil, .npmrc og pnpmfile kjørt gjennom selve kommandolinjen mot et midlertidig git-repo (basis = grenen `base`).
 * Alt er syntetisk; ingen registeroppslag. Hemmelighetslignende verdier settes sammen under kjøring og skal aldri finnes i noen utdata.
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/evolution/dependency-check.ts");
const KEY = ["_auth", "Token"].join("");
const SECRET = ["synthetic", "value", "not", "a", "secret"].join("-");
const HOST = ["private", "mirror", "invalid"].join(".");

function cli(dir, ...args) {
  const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", SCRIPT, "--cwd", dir, "--base", "base", ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}\n${r.stderr}` };
}
const jsonOf = (r) => JSON.parse(r.out.trim().split("\n").at(-1));
const codesOf = (r) => jsonOf(r).findings.map((f) => f.code);

/** Lager repoet fra `base`, bruker `change` på arbeidstreet og kjører porten med `--json` (default: arbeidstre mot `base`). */
function scenario(change, { base = baseFiles(), committed = false } = {}) {
  const dir = gitRepo(base);
  change(dir);
  if (!committed) return cli(dir, "--json");
  commitAll(dir);
  return cli(dir, "--head", "HEAD", "--json");
}
const lockAs = (packages) => (dir) => write(dir, { "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), ...packages }) });
/** Git i testrepoet uten brukerens globale/system-oppsett (symlenker og indeks styres av testen). */
const gitIn = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
const MODES_ALL = [["arbeidstreet", false], ["en head-ref", true]];
/** Lager (eller erstatter) en symlenke; mappen over opprettes. */
const link = (path, target) => (dir) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  rmSync(join(dir, path), { recursive: true, force: true });
  symlinkSync(target, join(dir, path));
};
const withDep = (name, version, spec) => (dir) => {
  write(dir, { "package.json": pkg({ zod: "^3.25.0", [name]: spec }) });
  lockAs({ [`${name}@${version}`]: res({ integrity: INTEGRITY(4) }) })(dir);
};

describe("dependency-check: ingen endring og vanlige endringer", () => {
  it("ingen endring: exit 0, uendret kjernesetning og Analysert-linjen", () => {
    const r = scenario(() => {});
    expect(r.code).toBe(0);
    expect(r.out).toContain("Ingen avhengighetsendringer.");
    expect(r.out).toContain("Analysert: package.json (alle nivåer), pnpm-lock.yaml, pnpm-workspace.yaml, .npmrc (alle nivåer), .pnpmfile.cjs/.mjs og package.json5/.yaml.");
    expect(r.out).toContain("Nye eller endrede .yarnrc*, .corepack.env, package-lock.json/npm-shrinkwrap.json (alle nivåer), binding.gyp og *.gypi og nye eller omdirigerte sporede symlenker flagges; sporede node_modules-stier og git-submoduler avvises.");
    expect(r.out).toContain("Det samme gjelder pnpm-lock.yaml og pnpm-workspace.yaml andre steder enn de to i roten (undermappe eller annen bokstavstørrelse).");
    expect(jsonOf(r)).toMatchObject({ exit_code: 0, change_class: "E0", findings: [], packages_added: [], packages_removed: [], supply_analyzed: true, supply_changed: false });
  });

  it("vanlig avhengighetsendring med lockfil (kun registerpakker): exit 0, mengden navn@versjon rapporteres", () => {
    const r = scenario(withDep("left-pad", "1.3.0", "^1.3.0"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("pnpm-lock.yaml: +1 pakke(r), -0 pakke(r)");
    expect(r.out).toContain("lagt til: left-pad@1.3.0");
    expect(jsonOf(r)).toMatchObject({ exit_code: 0, change_class: "E2", packages_added: ["left-pad@1.3.0"], packages_removed: [], findings: [] });
  });

  it("samme endring som commit (--head HEAD) gir samme resultat som arbeidstreet", () => {
    const a = scenario(withDep("left-pad", "1.3.0", "^1.3.0"));
    const b = scenario(withDep("left-pad", "1.3.0", "^1.3.0"), { committed: true });
    expect([b.code, jsonOf(b).packages_added]).toEqual([a.code, jsonOf(a).packages_added]);
    expect(scenario(lockAs({ "x@1.0.0": res({ integrity: INTEGRITY(2) }) }), { committed: true }).code).toBe(1);
  });
});

describe("dependency-check: lockfil", () => {
  it("lockfile_only_change: lockfil endret uten package.json-endring gir exit 1 og navngir pakkene", () => {
    const r = scenario(lockAs({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }));
    expect(r.code).toBe(1);
    expect(codesOf(r)).toEqual(["lockfile_only_change"]);
    expect(r.out).toContain("OPPMERKSOMHET lockfile_only_change (pnpm-lock.yaml)");
    expect(r.out).toContain("KREVER EIERENS OPPMERKSOMHET (lockfil, workspace, .npmrc, pnpmfile eller .yarnrc): pnpm-lock.yaml");
    expect(jsonOf(r).packages_added).toEqual(["left-pad@1.3.0"]);
    // En endring som kun står i lockfilen er fortsatt en avhengighetsendring (E2), ikke «ingen endring» (E0).
    expect(jsonOf(r)).toMatchObject({ change_class: "E2", supply_changed: true, changed: [] });
  });

  it.each([
    ["tarball på en annen vert", res({ integrity: INTEGRITY(7), tarball: `https://${HOST}/p/-/p-1.0.0.tgz` }), "tarball"],
    ["git", res({ type: "git", repo: `https://${HOST}/p.git`, commit: "0123456789abcdef0123456789abcdef01234567" }), "git"],
    ["katalog", res({ directory: "../p", type: "directory" }), "directory"],
    ["uten integritet", res({}), "no_integrity"]
  ])("ny pakke utenfor standardregisteret (%s): exit 1, og verten skrives aldri", (_name, resolution, reason) => {
    const r = scenario((dir) => {
      write(dir, { "package.json": pkg({ zod: "^3.25.0", p: "^1.0.0" }) });
      lockAs({ "p@1.0.0": resolution })(dir);
    });
    expect(r.code).toBe(1);
    expect(codesOf(r)).toEqual(["lockfile_non_registry_resolution:p@1.0.0"]);
    expect(r.out).toContain(`(${reason})`);
    expect(r.all).not.toContain(HOST);
  });

  it("et tarball-felt, også mot standardregisteret, krever eierens oppmerksomhet; kun integritet gjør ikke det", () => {
    const run = (resolution) => scenario((dir) => {
      write(dir, { "package.json": pkg({ zod: "^3.25.0", p: "^1.0.0" }) });
      lockAs({ "p@1.0.0": resolution })(dir);
    });
    const tarball = run(res({ integrity: INTEGRITY(7), tarball: "https://registry.npmjs.org/p/-/p-1.0.0.tgz" }));
    expect(tarball.code).toBe(1);
    expect(tarball.out).toContain("(tarball)");
    const plain = run(res({ integrity: INTEGRITY(7) }));
    expect(plain.code).toBe(0);
    expect(jsonOf(plain).findings).toEqual([]);
  });

  it("fjernet og endret integritet for samme navn@versjon gir exit 1 (selv med package.json-endring ellers)", () => {
    const base = baseFiles({ "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "p@1.0.0": res({ integrity: INTEGRITY(7) }) }) });
    const removed = scenario((dir) => write(dir, { "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "p@1.0.0": res({ tarball: "https://registry.npmjs.org/p/-/p-1.0.0.tgz" }) }) }), { base });
    expect(removed.code).toBe(1);
    expect(codesOf(removed)).toContain("lockfile_integrity_removed:p@1.0.0");
    const changed = scenario((dir) => write(dir, { "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "p@1.0.0": res({ integrity: INTEGRITY(9) }) }) }), { base });
    expect(changed.code).toBe(1);
    expect(codesOf(changed)).toContain("lockfile_integrity_changed:p@1.0.0");
  });

  it("pakke fjernet fra lockfilen sammen med package.json: exit 0 med -1 pakke", () => {
    const base = baseFiles({ "package.json": pkg({ zod: "^3.25.0", p: "^1.0.0" }), "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "p@1.0.0": res({ integrity: INTEGRITY(7) }) }) });
    const r = scenario((dir) => {
      write(dir, { "package.json": pkg({ zod: "^3.25.0" }) });
      lockAs({})(dir);
    }, { base });
    expect(r.code).toBe(0);
    expect(jsonOf(r).packages_removed).toEqual(["p@1.0.0"]);
  });

  it("lockfil slettet i arbeidstreet gir exit 1 (lockfile_removed)", () => {
    const r = scenario((dir) => rmSync(join(dir, "pnpm-lock.yaml")));
    expect(r.code).toBe(1);
    expect(codesOf(r)).toContain("lockfile_removed");
  });

  it("en lockfil som ikke kan tolkes sikkert gir exit 2, aldri 0", () => {
    for (const text of ["lockfileVersion: '10.0'\n", "ikke en lockfil\n", "lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0: {}\n"]) {
      const r = scenario((dir) => write(dir, { "pnpm-lock.yaml": text }));
      expect(r.code, text).toBe(2);
      expect(r.err).toContain("dependency-check: kunne ikke kjøre");
    }
  });
});

describe("dependency-check: URL-er i utskriften", () => {
  it("legitimasjon i en lockfil-URL skrives aldri, verken i teksten eller i --json", () => {
    const secret = [SECRET, "url"].join("-");
    const url = `https://bruker:${secret}@${HOST}/x.tgz`;
    const r = scenario(lockAs({ [`remote@${url}`]: res({ tarball: url }) }), { committed: true });
    expect(codesOf(r).some((c) => c.startsWith("lockfile_non_registry_resolution:remote@https://***@"))).toBe(true);
    expect(r.all).not.toContain(secret);
  });
});

describe("dependency-check: pnpm-workspace.yaml", () => {
  const base = baseFiles({ "pnpm-workspace.yaml": `${WORKSPACE}catalog:\n  zod: ^3.25.0\noverrides:\n  lodash: 4.17.21\nonlyBuiltDependencies:\n  - esbuild\n` });
  const edit = (from, to) => (dir) => write(dir, { "pnpm-workspace.yaml": base["pnpm-workspace.yaml"].replace(from, to) });
  it.each([
    ["pakkeglob lagt til", edit('"modules/*"', '"modules/*"\n  - "extra/*"'), "workspace_section_changed:packages"],
    ["catalog endret", edit("^3.25.0", "^3.26.0"), "workspace_section_changed:catalog"],
    ["override omdirigert", edit("4.17.21", "npm:other@1.0.0"), "workspace_section_changed:overrides"],
    ["byggetillatelse lagt til", edit("  - esbuild", "  - esbuild\n  - other-postinstall"), "workspace_section_changed:onlyBuiltDependencies"],
    ["ny toppnivåseksjon", edit("overrides:", "patchedDependencies:\n  zod@3.25.76: patches/zod.patch\noverrides:"), "workspace_section_changed:patchedDependencies"]
  ])("%s: exit 1", (_name, change, code) => {
    const r = scenario(change, { base });
    expect(r.code).toBe(1);
    expect(codesOf(r)).toEqual([code]);
    expect(r.out).toContain(`OPPMERKSOMHET ${code} (pnpm-workspace.yaml)`);
  });
  it("kun kommentar-/blank-endring: exit 0 og ingen funn", () => {
    const r = scenario((dir) => write(dir, { "pnpm-workspace.yaml": `# kommentar\n\n${base["pnpm-workspace.yaml"]}\n` }), { base });
    expect(r.code).toBe(0);
    expect(jsonOf(r)).toMatchObject({ findings: [], supply_changed: false, change_class: "E0" });
  });
  it("workspace-fil fjernet eller ny: exit 1", () => {
    const removed = scenario((dir) => rmSync(join(dir, "pnpm-workspace.yaml")));
    expect(removed.code).toBe(1);
    expect(codesOf(removed)).toEqual(["workspace_file_removed"]);
    const without = baseFiles();
    delete without["pnpm-workspace.yaml"];
    const added = scenario((dir) => write(dir, { "pnpm-workspace.yaml": WORKSPACE }), { base: without });
    expect(added.code).toBe(1);
    expect(codesOf(added)).toEqual(["workspace_file_added"]);
  });
  it("en workspace-fil med flere YAML-dokumenter kan ikke tolkes: exit 2", () => {
    const r = scenario((dir) => write(dir, { "pnpm-workspace.yaml": `${WORKSPACE}---\nextra: true\n` }));
    expect(r.code).toBe(2);
    expect(r.err).toContain("flere YAML-dokumenter");
  });
});

describe(".npmrc og pnpmfile", () => {
  it("en fil over 16 MB kan ikke analyseres: exit 2, aldri 0", () => {
    const dir = gitRepo(baseFiles());
    write(dir, { ".npmrc": `${"#".repeat(16 * 1024 * 1024)}\n` });
    const r = cli(dir, "--json");
    rmSync(join(dir, ".npmrc"));
    expect(r.code).toBe(2);
    expect(r.err).toContain("over 16 MB");
  });

  it("ny .npmrc i roten og nøstet (også med ikke-ASCII-sti): exit 1 med funn per sti", () => {
    for (const path of [".npmrc", "apps/web/.npmrc", "modules/ü æ/.npmrc"]) {
      const r = scenario((dir) => write(dir, { [path]: "save-exact=true\n" }));
      expect(r.code, path).toBe(1);
      expect(codesOf(r), path).toEqual([`npmrc_added:${path}`]);
    }
  });
  it("endret .npmrc: exit 1; kun kommentar-/blank-endring: exit 0", () => {
    const base = baseFiles({ ".npmrc": "save-exact=true\n" });
    const changed = scenario((dir) => write(dir, { ".npmrc": `registry=https://${HOST}/\n` }), { base });
    expect(changed.code).toBe(1);
    expect(codesOf(changed)).toEqual(["npmrc_changed:.npmrc"]);
    expect(changed.all).not.toContain(HOST);
    expect(scenario((dir) => write(dir, { ".npmrc": "# kommentar\n\nsave-exact = true\n" }), { base }).code).toBe(0);
  });
  it.each([
    ["legitimasjonsnøkkel med vert", `//${HOST}/:${KEY}=${SECRET}\n`],
    ["bar legitimasjonsnøkkel", `_password=${SECRET}\n`],
    ["miljøvariabel-referanse som verdi", `//${HOST}/:${KEY}=\${NPM_VAR}\n`],
    ["URL med innebygd legitimasjon", `registry=https://user:${SECRET}@${HOST}/\n`]
  ])("%s i .npmrc: AVVIST (exit 1), verdi og vert skrives aldri", (_name, content) => {
    const r = scenario((dir) => write(dir, { ".npmrc": content }));
    expect(r.code).toBe(1);
    expect(codesOf(r)).toContain("npmrc_credential:.npmrc:1");
    expect(r.out).toContain("AVVIST (legitimasjon i .npmrc): .npmrc");
    expect(jsonOf(r).ok).toBe(false);
    for (const leak of [SECRET, HOST, "NPM_VAR"]) expect(r.all, leak).not.toContain(leak);
  });
  it("en .npmrc med legitimasjon som ikke er endret, er fortsatt AVVIST", () => {
    const r = scenario(() => {}, { base: baseFiles({ ".npmrc": `${KEY}=${SECRET}\n` }) });
    expect(r.code).toBe(1);
    expect(r.out).toContain("AVVIST (legitimasjon i .npmrc)");
    expect(r.all).not.toContain(SECRET);
  });
  it("fjernet .npmrc er kun informasjon (exit 0)", () => {
    const r = scenario((dir) => rmSync(join(dir, ".npmrc")), { base: baseFiles({ ".npmrc": "save-exact=true\n" }) });
    expect(r.code).toBe(0);
    expect(codesOf(r)).toEqual(["npmrc_removed:.npmrc"]);
  });
  it("en .npmrc under node_modules/ ignoreres", () => {
    expect(scenario((dir) => write(dir, { "node_modules/x/.npmrc": `${KEY}=${SECRET}\n` })).code).toBe(0);
  });
  it("ny .pnpmfile.cjs (kode som kan skrive om avhengigheter): exit 1", () => {
    const r = scenario((dir) => write(dir, { ".pnpmfile.cjs": "module.exports = { hooks: {} };\n" }));
    expect(r.code).toBe(1);
    expect(codesOf(r)).toEqual(["pnpmfile_added:.pnpmfile.cjs"]);
  });
});

describe("dependency-check: filer som ikke kan leses regnes aldri som fraværende", () => {
  const BOM = "\uFEFF";
  const withBom = (content) => `${BOM}${JSON.stringify(content)}`;
  it.each([
    ["rotens package.json", "package.json"],
    ["en arbeidsområdepakke", "apps/web/package.json"]
  ])("BOM i %s: innholdet leses (en git-avhengighet oppdages), og en ren BOM-endring er ingen endring", (_name, path) => {
    const base = baseFiles({ "apps/web/package.json": pkg({ zod: "^3.25.0" }) });
    const added = scenario((dir) => write(dir, { [path]: withBom(pkg({ zod: "^3.25.0", p: `git+https://${HOST}/p.git` })) }), { base });
    expect(added.code).toBe(1);
    expect(jsonOf(added).owner_review).toEqual([path]);
    expect(jsonOf(added).changed.map((c) => c.path)).toEqual([path]);
    expect(added.all).not.toContain(HOST);
    const onlyBom = scenario((dir) => write(dir, { [path]: withBom(pkg({ zod: "^3.25.0" })) }), { base });
    expect(onlyBom.code).toBe(0);
    expect(jsonOf(onlyBom).changed).toEqual([]);
    // BOM allerede i basisen: endringen etter den sammenlignes mot det tolkede innholdet
    const bomBase = scenario((dir) => write(dir, { [path]: withBom(pkg({ zod: "^3.25.0", p: `git+https://${HOST}/p.git` })) }), { base: baseFiles({ [path]: withBom(pkg({ zod: "^3.25.0" })) }) });
    expect(bomBase.code).toBe(1);
    expect(jsonOf(bomBase).owner_review).toEqual([path]);
  });

  it.each([
    ["ugyldig JSON", "{ ikke json"],
    ["to BOM på rad", `${"\uFEFF".repeat(2)}{}`],
    ["tom fil", ""]
  ])("%s i en package.json: exit 2 med filstien, i arbeidstreet og i en commit", (_name, content) => {
    for (const committed of [false, true]) {
      const r = scenario((dir) => write(dir, { "apps/web/package.json": content }), { committed });
      expect(r.code, String(committed)).toBe(2);
      expect(r.err).toContain('"apps/web/package.json": ugyldig JSON');
    }
  });

  it.each(["package.json", "apps/web/package.json", ".npmrc", "apps/web/.pnpmfile.cjs", "apps/web/binding.gyp", "apps/web/common.gypi"])("en %s som ikke kan leses (symlenke til en mappe eller uten mål) gir exit 2", (path) => {
    for (const target of ["..", "finnes-ikke"]) {
      const r = scenario((dir) => {
        write(dir, { "apps/web/x": "x" });
        rmSync(join(dir, path), { force: true });
        symlinkSync(target, join(dir, path));
      });
      expect(r.code, target).toBe(2);
      expect(r.err).toContain(`${JSON.stringify(path)}: filen kan ikke leses`);
    }
  });

  it("en slettet fil (i arbeidstreet) regnes fortsatt som fraværende", () => {
    const base = baseFiles({ "apps/web/package.json": pkg({ zod: "^3.25.0" }) });
    const r = scenario((dir) => rmSync(join(dir, "apps/web/package.json")), { base });
    expect(r.code).toBe(0);
    expect(jsonOf(r).changed.map((c) => c.path)).toEqual(["apps/web/package.json"]);
  });
});

describe("dependency-check: stifiltre", () => {
  it("store og små bokstaver i filnavnet har ingenting å si for .npmrc, .pnpmfile og package.json", () => {
    const npmrc = scenario((dir) => write(dir, { "apps/web/.NPMRC": "save-exact=true\n" }));
    expect(codesOf(npmrc)).toEqual(["npmrc_added:apps/web/.NPMRC"]);
    const pnpmfile = scenario((dir) => write(dir, { ".Pnpmfile.CJS": "module.exports = {};\n" }));
    expect(codesOf(pnpmfile)).toEqual(["pnpmfile_added:.Pnpmfile.CJS"]);
    const manifest = scenario((dir) => write(dir, { "apps/web/Package.JSON": pkg({ p: `git+https://${HOST}/p.git` }) }));
    expect(manifest.code).toBe(1);
    expect(jsonOf(manifest).owner_review).toEqual(["apps/web/Package.JSON"]);
  });

  it("node_modules utelates kun når et helt stiledd heter det", () => {
    const files = Object.fromEntries(["not_node_modules/.npmrc", "node_modules_x/.npmrc", "apps/node_modules.d/.npmrc", "apps/web/node_modules/x/.npmrc", "node_modules/.npmrc"].map((p) => [p, "save-exact=true\n"]));
    const r = scenario((dir) => write(dir, files));
    expect(codesOf(r).sort()).toEqual(["npmrc_added:apps/node_modules.d/.npmrc", "npmrc_added:node_modules_x/.npmrc", "npmrc_added:not_node_modules/.npmrc"]);
  });
});

describe("dependency-check: .yarnrc (yarn kan kjøre et repo-skript derfra)", () => {
  const RC = "yarnPath: ./tools/x.cjs\n";
  it.each([".yarnrc", ".yarnrc.yml", "apps/web/.yarnrc.yml", ".YarnRC.yml"])("ny %s: exit 1 med eget funn, innholdet skrives aldri", (path) => {
    const r = scenario((dir) => write(dir, { [path]: RC }), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, [`yarnrc_added:${path}`]]);
    expect(jsonOf(r)).toMatchObject({ owner_review: [path], change_class: "E2", supply_changed: true });
    expect(r.out).toContain(`KREVER EIERENS OPPMERKSOMHET (lockfil, workspace, .npmrc, pnpmfile eller .yarnrc): ${path}`);
    expect(r.all).not.toContain("tools/x.cjs");
  });
  it("endret: exit 1; kun linjeskift-form eller mellomrom til slutt: exit 0; fjernet: kun informasjon", () => {
    const base = baseFiles({ ".yarnrc.yml": RC });
    expect(codesOf(scenario((dir) => write(dir, { ".yarnrc.yml": "yarnPath: ./tools/y.cjs\n" }), { base }))).toEqual(["yarnrc_changed:.yarnrc.yml"]);
    const same = scenario((dir) => write(dir, { ".yarnrc.yml": "yarnPath: ./tools/x.cjs  \r\n" }), { base });
    expect([same.code, codesOf(same)]).toEqual([0, []]);
    const removed = scenario((dir) => rmSync(join(dir, ".yarnrc.yml")), { base });
    expect([removed.code, codesOf(removed)]).toEqual([0, ["yarnrc_removed:.yarnrc.yml"]]);
  });
  it("en fil som bare ligner på navnet gir ingen funn", () => {
    const r = scenario((dir) => write(dir, { "yarnrc.yml": RC, "docs/my.yarnrc": RC }), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([0, []]);
  });
});

describe("dependency-check: en innsjekket node_modules AVVISES (pnpm gjenbruker det som alt ligger der)", () => {
  const plant = (paths) => (dir) => write(dir, Object.fromEntries(paths.map((p) => [p, "x\n"])));
  const stage = (dir, ...paths) => spawnSync("git", ["add", "-f", ...paths], { cwd: dir, encoding: "utf8" });
  const SUMMARY = "AVVIST (innsjekket node_modules): ";

  it.each([
    ["rotens mappe", ["node_modules/good/index.js", "node_modules/.pnpm/lock.yaml"], ["node_modules"]],
    ["en mappe inne i en arbeidsområdepakke", ["apps/web/node_modules/x/index.js"], ["apps/web/node_modules"]],
    ["andre store og små bokstaver", ["Node_Modules/x/a.js", "apps/NODE_MODULES/b.js"], ["Node_Modules", "apps/NODE_MODULES"]],
    ["punktum eller mellomrom bak navnet (Windows fjerner det)", ["node_modules./a.js", "x/node_modules /b.js"], ["node_modules.", "x/node_modules "]],
    ["en fil med det navnet", ["docs/node_modules"], ["docs/node_modules"]]
  ])("%s", (_label, paths, dirs) => {
    const r = scenario(plant(paths), { committed: true });
    expect(r.code).toBe(1);
    expect(codesOf(r).sort()).toEqual(dirs.map((d) => `tracked_node_modules:${d}`).sort());
    expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: false, change_class: "E2", supply_changed: true });
    expect(jsonOf(r).rejected.sort()).toEqual([...dirs].sort());
    expect(r.out).toContain(`${SUMMARY}${[...dirs].sort().join(", ")}`);
    expect(r.out).not.toContain("legitimasjon i .npmrc");
  });

  it("en symlenke med navnet node_modules avvises", () => {
    const r = scenario((dir) => symlinkSync("vendor", join(dir, "node_modules")), { committed: true });
    expect(codesOf(r)).toEqual(["tracked_node_modules:node_modules"]);
  });

  it("også det som bare er lagt i indeksen (arbeidstre-modus) teller; uversjonerte filer gjør ikke", () => {
    const staged = scenario((dir) => {
      plant(["node_modules/x/index.js"])(dir);
      stage(dir, "node_modules/x/index.js");
    });
    expect([staged.code, codesOf(staged)]).toEqual([1, ["tracked_node_modules:node_modules"]]);
    const untracked = scenario(plant(["node_modules/x/index.js", "apps/web/node_modules/y/index.js"]));
    expect([untracked.code, codesOf(untracked)]).toEqual([0, []]);
  });

  it("en mappe som alt ligger i basen avvises fortsatt; en PR som fjerner den er ren", () => {
    const base = baseFiles({ "node_modules/x/index.js": "x\n" });
    const same = scenario(() => {}, { base });
    expect([same.code, codesOf(same)]).toEqual([1, ["tracked_node_modules:node_modules"]]);
    const removed = scenario((dir) => spawnSync("git", ["rm", "-r", "-q", "--", "node_modules"], { cwd: dir, encoding: "utf8" }), { base, committed: true });
    expect([removed.code, codesOf(removed)]).toEqual([0, []]);
  });

  it("navn som bare ligner, gir ingen funn", () => {
    const r = scenario(plant(["not_node_modules/a.js", "node_modules_x/a.js", "apps/node_modules.d/a.js", "docs/node_modules.md"]), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([0, []]);
  });

  it("den står på egen linje ved siden av legitimasjon i .npmrc", () => {
    const r = scenario((dir) => write(dir, { "node_modules/x/index.js": "x\n", ".npmrc": `${KEY}=${SECRET}\n` }), { committed: true });
    expect(r.out).toContain("AVVIST (legitimasjon i .npmrc): .npmrc");
    expect(r.out).toContain(`${SUMMARY}node_modules`);
    expect(r.all).not.toContain(SECRET);
  });
});

describe("dependency-check: packageManager må være eksakt pnpm@X.Y.Z, og enhver endring flagges", () => {
  const PINNED = "pnpm@9.15.9";
  const SHA = `${PINNED}+sha512.${"ab".repeat(64)}`;
  const manifest = (value, deps = { zod: "^3.25.0" }) => ({ ...pkg(deps), packageManager: value });
  const base = (value = PINNED) => baseFiles({ "package.json": manifest(value) });
  const set = (value, path = "package.json") => (dir) => write(dir, { [path]: manifest(value) });
  const INVALID = "AVVIST (ugyldig packageManager): ";
  const CHANGED = "KREVER EIERENS OPPMERKSOMHET (packageManager endret): ";
  const SUPPLY_LINE = "(lockfil, workspace, .npmrc, pnpmfile eller .yarnrc)";
  const PKG_LINE = "(ikke-registerkilde, install-skript, override/resolution/patch eller alias)";

  it.each([
    ["et alias", "pnpm@npm:zz-not-pnpm@1.0.0"],
    ["en URL", `pnpm@https://${HOST}/pnpm.tgz`]
  ])("%s: AVVIST og flagget som endret (exit 1), og verdien skrives aldri", (_label, value) => {
    const r = scenario(set(value), { base: base(), committed: true });
    expect(r.code).toBe(1);
    expect(codesOf(r)).toEqual(["package_manager_invalid:package.json", "package_manager_changed:package.json"]);
    expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: false, change_class: "E2", rejected: ["package.json"], owner_review: [] });
    expect(r.out).toContain(`${INVALID}package.json`);
    expect(r.out).toContain(`${CHANGED}package.json`);
    expect(r.out).not.toContain(SUPPLY_LINE);
    expect(r.out).not.toContain("typosquat");
    expect(r.all).not.toContain(HOST);
    expect(r.all).not.toContain("zz-not-pnpm");
  });

  it("dagens form godtas uendret, med og uten +sha", () => {
    for (const value of [PINNED, SHA]) {
      const r = scenario(() => {}, { base: base(value), committed: true });
      expect([r.code, codesOf(r), jsonOf(r).change_class]).toEqual([0, [], "E0"]);
    }
  });

  it("en ugyldig verdi som alt ligger i basen AVVISES fortsatt", () => {
    const r = scenario(() => {}, { base: base("pnpm@latest") });
    expect([r.code, codesOf(r)]).toEqual([1, ["package_manager_invalid:package.json"]]);
    expect(r.out).toContain(`${INVALID}package.json`);
    expect(r.out).not.toContain(CHANGED);
  });

  it.each([
    ["en annen versjon", set("pnpm@9.15.8")],
    ["et +sha legges til", set(SHA)],
    ["feltet fjernes", (dir) => write(dir, { "package.json": pkg({ zod: "^3.25.0" }) })]
  ])("endring mot basen (%s): eierens oppmerksomhet på egen linje (exit 1)", (_label, change) => {
    const r = scenario(change, { base: base() });
    expect(r.code).toBe(1);
    expect(codesOf(r)).toEqual(["package_manager_changed:package.json"]);
    expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: true, change_class: "E2", rejected: [], owner_review: ["package.json"] });
    expect(r.out).toContain(`${CHANGED}package.json`);
    expect(r.out).not.toContain(SUPPLY_LINE);
    expect(r.out).not.toContain(PKG_LINE);
    expect(r.out).not.toContain(INVALID);
  });

  it("gjelder alle sporede package.json, ikke bare roten", () => {
    const r = scenario(set("pnpm@npm:zz@1.0.0", "apps/web/package.json"), { base: base(), committed: true });
    expect(codesOf(r)).toEqual(["package_manager_invalid:apps/web/package.json", "package_manager_changed:apps/web/package.json"]);
    expect(r.out).toContain(`${INVALID}apps/web/package.json`);
  });

  it("sammen med avhengighetsendring: ingen feilmerking som typosquat eller pakkeflagg", () => {
    const added = { zod: "^3.25.0", "left-pad": "^1.3.0" };
    const withLock = (dir) => {
      write(dir, { "package.json": manifest("pnpm@latest", added) });
      lockAs({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) })(dir);
    };
    const r = scenario(withLock, { base: base() });
    expect(jsonOf(r)).toMatchObject({ ok: false, rejected: ["package.json"], owner_review: [] });
    expect(r.out).toContain(`${INVALID}package.json`);
    expect(r.out).not.toContain("AVVIST (typosquat");
    expect(r.out).not.toContain(PKG_LINE);
    const valid = scenario((dir) => {
      write(dir, { "package.json": manifest("pnpm@9.15.8", added) });
      lockAs({ "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) })(dir);
    }, { base: base() });
    expect([valid.code, codesOf(valid)]).toEqual([1, ["package_manager_changed:package.json"]]);
    expect(valid.out).not.toContain(PKG_LINE);
  });

  it("pakkeflagg og packageManager-funn på samme fil står begge i sammendraget", () => {
    const r = scenario((dir) => write(dir, { "package.json": manifest("pnpm@latest", { zod: "^3.25.0", p: "github:someone/p" }) }), { base: base() });
    expect(jsonOf(r)).toMatchObject({ rejected: ["package.json"], owner_review: [] });
    expect(r.out).toContain(`${PKG_LINE}: package.json`);
    expect(r.out).toContain(`${INVALID}package.json`);
    const typo = scenario((dir) => write(dir, { "package.json": manifest("pnpm@latest", { zod: "^3.25.0", lodsh: "^4.17.21" }) }), { base: base() });
    expect(typo.out).toContain("AVVIST (typosquat-mistanke): package.json");
    expect(typo.out).toContain(`${INVALID}package.json`);
    expect(typo.out).not.toContain(PKG_LINE);
    expect(jsonOf(typo).rejected).toEqual(["package.json"]);
    const both = scenario((dir) => write(dir, { "package.json": manifest("pnpm@9.15.8", { zod: "^3.25.0", p: "github:someone/p" }) }), { base: base() });
    expect(jsonOf(both)).toMatchObject({ rejected: [], owner_review: ["package.json"] });
    expect(jsonOf(both).owner_review).toHaveLength(1);
    expect(both.out).not.toContain(SUPPLY_LINE);
  });

  it("supply-linjen nevner bare supply-filene, aldri package.json med kun et packageManager-funn", () => {
    const r = scenario((dir) => write(dir, { "package.json": manifest("pnpm@9.15.8"), ".npmrc": "save-exact=true\n" }), { base: base() });
    expect(codesOf(r)).toEqual(["npmrc_added:.npmrc", "package_manager_changed:package.json"]);
    expect(r.out).toContain(`KREVER EIERENS OPPMERKSOMHET ${SUPPLY_LINE}: .npmrc\n`);
    expect(r.out).toContain(`${CHANGED}package.json`);
  });
});

describe("dependency-check: en symlenket fil på en head-ref kan ikke analyseres", () => {
  const linkAt = (path, target) => (dir) => {
    rmSync(join(dir, path), { force: true });
    write(dir, { [join(dirname(path), "vendor-file")]: "x\n" });
    symlinkSync(target, join(dir, path));
  };

  it.each(["package.json", "apps/web/Package.json", "package.json5", "package.yaml", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "apps/web/.pnpmfile.cjs", ".pnpmfile.mjs", ".yarnrc", ".yarnrc.yml", "apps/web/binding.gyp", "apps/web/Binding.gyp.", "apps/web/common.gypi", "apps/web/Config.GYPI.", ".corepack.env", "apps/web/.Corepack.env.", "apps/web/package-lock.json", "npm-shrinkwrap.json", "apps/web/pnpm-lock.yaml.", "PNPM-WORKSPACE.yaml "])("%s: exit 2 (git viser lenkemålet, ikke det pnpm leser)", (path) => {
    const r = scenario((dir) => {
      write(dir, { "apps/web/keep": "x" });
      linkAt(path, "vendor-file")(dir);
    }, { committed: true });
    expect(r.code).toBe(2);
    expect(r.err).toContain(`${JSON.stringify(path)}: symlenke på head`);
  });

  it("et lenkemål som selv er gyldig JSON gir verken stille exit 0 på ref eller i arbeidstreet", () => {
    const target = JSON.stringify({ name: "x", dependencies: { zod: "^3.25.0" }, packageManager: "pnpm@9.15.9" });
    const plant = (dir) => {
      write(dir, { [target]: { name: "x", dependencies: { zod: "^3.25.0" }, packageManager: "pnpm@npm:zz-not-pnpm@1.0.0" } });
      rmSync(join(dir, "package.json"));
      symlinkSync(target, join(dir, "package.json"));
    };
    const base = baseFiles({ "package.json": JSON.parse(target) });
    const byRef = scenario(plant, { base, committed: true });
    expect(byRef.code).toBe(2);
    expect(byRef.err).toContain('"package.json": symlenke på head');
    const byTree = scenario((dir) => {
      plant(dir);
      gitIn(dir, "add", "-A");
    }, { base });
    expect([byTree.code, codesOf(byTree)]).toEqual([1, ["symlink_added:package.json", "package_manager_invalid:package.json", "package_manager_changed:package.json"]]);
  });

  it("en symlenke porten ikke leser gir ikke exit 2 fra ref, men er et funn for eieren", () => {
    const r = scenario((dir) => {
      write(dir, { "docs/vendor-file": "x" });
      symlinkSync("vendor-file", join(dir, "docs/package.json.md"));
      symlinkSync("vendor-file", join(dir, "docs/team.npmrc"));
    }, { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_added:docs/package.json.md", "symlink_added:docs/team.npmrc"]]);
  });
});

describe("dependency-check: en ny eller omdirigert sporet symlenke krever eierens oppmerksomhet", () => {
  const SUMMARY = "KREVER EIERENS OPPMERKSOMHET (symbolsk lenke): ";
  const VENDOR = () => baseFiles({ "vendor/p/package.json": { name: "p", scripts: { postinstall: "node x.js" } } });
  /** Endrer arbeidstreet og legger alt i indeksen (arbeidstre-modus) eller committer (head-ref). */
  const run = (dir, change, committed) => {
    change(dir);
    if (!committed) {
      gitIn(dir, "add", "-A");
      return cli(dir, "--json");
    }
    commitAll(dir);
    return cli(dir, "--head", "HEAD", "--json");
  };
  /** Et repo der basen alt har lenkene `setup` lager. */
  const linked = (files, setup) => {
    const dir = gitRepo(files);
    setup(dir);
    commitAll(dir, "basis med lenker");
    gitIn(dir, "branch", "-f", "base");
    return dir;
  };

  it.each(MODES_ALL)("en ny lenke til en mappe i repoet, i %s: exit 1 og egen linje, lenkemålet skrives aldri", (_label, committed) => {
    const r = run(gitRepo(VENDOR()), link("modules/p", "../vendor/p"), committed);
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_added:modules/p"]]);
    expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: true, change_class: "E2", supply_changed: true, rejected: [], owner_review: ["modules/p"] });
    expect(jsonOf(r).findings[0]).toMatchObject({ severity: "owner_review", path: "modules/p" });
    expect(r.out).toContain(`${SUMMARY}modules/p\n`);
    expect(r.out).not.toContain("(lockfil, workspace, .npmrc, pnpmfile eller .yarnrc)");
    expect(r.all).not.toContain("../vendor/p");
  });

  it.each([["en fil", "../package.json"], ["utenfor repoet", "../../outside"], ["en absolutt sti", "/nonexistent-target"], ["ingenting", "missing"]])("en ny lenke til %s flagges også", (_label, target) => {
    for (const [, committed] of MODES_ALL) {
      const r = run(gitRepo(baseFiles()), link("docs/l", target), committed);
      expect([r.code, codesOf(r)], String(committed)).toEqual([1, ["symlink_added:docs/l"]]);
    }
  });

  it("uendrede lenker er uendret: ingen funn (arbeidstre og head-ref)", () => {
    for (const [, committed] of MODES_ALL) {
      const r = run(linked(VENDOR(), link("modules/p", "../vendor/p")), () => {}, committed);
      expect([r.code, codesOf(r), jsonOf(r).change_class], String(committed)).toEqual([0, [], "E0"]);
    }
  });

  it.each(MODES_ALL)("en omdirigert lenke i %s: exit 1 med symlink_changed", (_label, committed) => {
    const r = run(linked(baseFiles(), link("docs/l", "a")), link("docs/l", "b"), committed);
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_changed:docs/l"]]);
    expect(r.out).toContain(`${SUMMARY}docs/l\n`);
  });

  it.each(MODES_ALL)("lenkemål som ikke er gyldig UTF-8 sammenlignes byte for byte, i %s", (_label, committed) => {
    // To ulike mål som begge blir samme tekst hvis de dekodes som UTF-8: endringen må likevel telle.
    const r = run(linked(baseFiles(), link("docs/l", Buffer.from([0xff, 0x61]))), link("docs/l", Buffer.from([0xfe, 0x61])), committed);
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_changed:docs/l"]]);
  });

  it("ustaget i arbeidstreet: en omdirigert lenke og en sporet fil byttet mot en lenke teller", () => {
    const dir = linked(baseFiles({ "docs/f": "x\n" }), link("docs/l", "a"));
    link("docs/l", "b")(dir);
    link("docs/f", "l")(dir);
    const r = cli(dir, "--json");
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_added:docs/f", "symlink_changed:docs/l"]]);
  });

  it("det som er lagt i indeksen teller også når filen på disk etterpå er byttet mot en vanlig fil", () => {
    const dir = gitRepo(baseFiles());
    link("docs/l", "a")(dir);
    gitIn(dir, "add", "-A");
    rmSync(join(dir, "docs/l"));
    write(dir, { "docs/l": "vanlig\n" });
    const r = cli(dir, "--json");
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_added:docs/l"]]);
  });

  it("uten symlenkestøtte på disken (core.symlinks=false) leses lenken fra indeksen", () => {
    const dir = gitRepo(baseFiles());
    gitIn(dir, "config", "core.symlinks", "false");
    const sha = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: "../vendor/p", encoding: "utf8" }).stdout.trim();
    write(dir, { "modules/p": "../vendor/p" });
    gitIn(dir, "update-index", "--add", "--cacheinfo", `120000,${sha},modules/p`);
    const r = cli(dir, "--json");
    expect([r.code, codesOf(r)]).toEqual([1, ["symlink_added:modules/p"]]);
  });

  it("fjernet lenke, og lenke byttet mot en vanlig fil, er bare informasjon", () => {
    const dir = linked(baseFiles(), (d) => {
      link("docs/l", "a")(d);
      link("docs/m", "a")(d);
    });
    const r = run(dir, (d) => {
      rmSync(join(d, "docs/l"));
      rmSync(join(d, "docs/m"));
      write(d, { "docs/m": "vanlig\n" });
    }, true);
    expect([r.code, codesOf(r)]).toEqual([0, ["symlink_removed:docs/l", "symlink_removed:docs/m"]]);
    expect(jsonOf(r).findings.map((f) => f.severity)).toEqual(["info", "info"]);
    expect(r.out).not.toContain(SUMMARY);
  });

  it("en uversjonert lenke teller ikke (porten ser på sporede lenker)", () => {
    const r = scenario(link("docs/u", "x"));
    expect([r.code, codesOf(r)]).toEqual([0, []]);
  });

  it("lenker under node_modules meldes av node_modules-avvisningen alene", () => {
    const r = run(gitRepo(baseFiles()), link("apps/web/node_modules/y", "x"), true);
    expect([r.code, codesOf(r)]).toEqual([1, ["tracked_node_modules:apps/web/node_modules"]]);
  });

  it("en lenke med et spesielt navn (__proto__) går ikke tapt", () => {
    for (const [, committed] of MODES_ALL) {
      const r = run(gitRepo(baseFiles()), link("__proto__", "x"), committed);
      expect([r.code, codesOf(r)], String(committed)).toEqual([1, ["symlink_added:__proto__"]]);
    }
  });
});

describe("dependency-check: en ny eller endret *.gypi krever eierens oppmerksomhet", () => {
  const GYPI = '{"variables": {"x": "<!(node -e 0)"}}\n';
  const FILE = "apps/web/common.gypi";
  const SUMMARY = "KREVER EIERENS OPPMERKSOMHET (*.gypi, byggeoppsett for node-gyp): ";

  it.each(["apps/web/common.gypi", "apps/web/config.gypi", "common.gypi", "deps/x/Include.GYPI", "apps/web/x.gypi.", "apps/web/x.gypi "])("ny %s: exit 1 med eget funn og egen sammendragslinje; innholdet skrives aldri", (path) => {
    for (const [, committed] of MODES_ALL) {
      const r = scenario((dir) => write(dir, { [path]: GYPI }), { committed });
      expect([r.code, codesOf(r)], String(committed)).toEqual([1, [`gypi_added:${path}`]]);
      expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: true, change_class: "E2", supply_changed: true, rejected: [], owner_review: [path] });
      expect(r.out).toContain(`${SUMMARY}${path}\n`);
      expect(r.out).not.toContain("(lockfil, workspace, .npmrc, pnpmfile eller .yarnrc)");
      expect(r.all).not.toContain("<!(node");
    }
  });

  it("endret: exit 1; CRLF og BOM alene er ingen endring; uendret er stille; fjernet er bare informasjon", () => {
    const base = baseFiles({ [FILE]: GYPI });
    const changed = scenario((dir) => write(dir, { [FILE]: GYPI.replace("0", "1") }), { base, committed: true });
    expect([changed.code, codesOf(changed)]).toEqual([1, [`gypi_changed:${FILE}`]]);
    const reformatted = scenario((dir) => write(dir, { [FILE]: `\uFEFF${GYPI.replace(/\n/g, "\r\n")}` }), { base });
    expect([reformatted.code, codesOf(reformatted)]).toEqual([0, []]);
    const untouched = scenario(() => {}, { base, committed: true });
    expect([untouched.code, codesOf(untouched)]).toEqual([0, []]);
    const removed = scenario((dir) => rmSync(join(dir, FILE)), { base, committed: true });
    expect([removed.code, codesOf(removed), jsonOf(removed).findings[0].severity]).toEqual([0, [`gypi_removed:${FILE}`], "info"]);
    expect(removed.out).not.toContain(SUMMARY);
  });

  it("navn som bare ligner, gir ingen funn", () => {
    const names = ["docs/gypi", "docs/x.gypix", "docs/x.gypi.md", "docs/x_gypi"];
    const r = scenario((dir) => write(dir, Object.fromEntries(names.map((p) => [p, GYPI]))), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([0, []]);
  });
});

describe("dependency-check: binding.gyp (pnpm kjører node-gyp rebuild av seg selv)", () => {
  const GYP = '{"targets": [{"target_name": "x", "type": "none", "sources": ["<!(node -e 0)"]}]}\n';
  const APP = "apps/web";
  const FILE = `${APP}/binding.gyp`;
  const app = (scripts, extra = {}) => ({ name: "web", ...(scripts ? { scripts } : {}), ...extra });
  const withApp = (over = {}) => baseFiles({ "apps/web/package.json": app(), ...over });
  const SUMMARY = "KREVER EIERENS OPPMERKSOMHET (binding.gyp, implisitt install-skript): ";
  const MODES = [["arbeidstreet", false], ["en head-ref", true]];

  it.each(MODES)("ny fil i %s: exit 1 med eget funn og egen sammendragslinje; innholdet skrives aldri", (_label, committed) => {
    const r = scenario((dir) => write(dir, { [FILE]: GYP }), { base: withApp(), committed });
    expect([r.code, codesOf(r)]).toEqual([1, [`binding_gyp_added:${FILE}`]]);
    expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: true, change_class: "E2", supply_changed: true, rejected: [], owner_review: [FILE] });
    expect(jsonOf(r).findings[0]).toMatchObject({ severity: "owner_review", path: FILE });
    expect(r.out).toContain(`${SUMMARY}${FILE}\n`);
    expect(r.out).not.toContain("(lockfil, workspace, .npmrc, pnpmfile eller .yarnrc)");
    expect(r.all).not.toContain("<!(node");
  });

  it.each(["binding.gyp", "apps/web/Binding.GYP", "apps/web/binding.gyp.", "apps/web/binding.gyp ", "docs/sample/binding.gyp"])("%s teller (rot og alle nivåer, uansett bokstavform og punktum/mellomrom til slutt)", (path) => {
    for (const [, committed] of MODES) {
      const r = scenario((dir) => write(dir, { [path]: GYP }), { base: withApp(), committed });
      expect([r.code, codesOf(r)], String(committed)).toEqual([1, [`binding_gyp_added:${path}`]]);
    }
  });

  it("navn som bare ligner, gir ingen funn", () => {
    const names = ["apps/web/my.binding.gyp", "apps/web/binding.gyp.md", "docs/binding_gyp", "apps/web/binding.gyp2", "apps/web/x.gyp"];
    const r = scenario((dir) => write(dir, Object.fromEntries(names.map((p) => [p, GYP]))), { base: withApp(), committed: true });
    expect([r.code, codesOf(r)]).toEqual([0, []]);
  });

  it("endret: exit 1, også bare et mellomrom; CRLF og BOM alene er ingen endring; uendret er stille; fjernet er bare informasjon", () => {
    const base = withApp({ [FILE]: GYP });
    for (const changed of [GYP.replace('"x"', '"y"'), GYP.replace("\n", " \n")]) {
      const r = scenario((dir) => write(dir, { [FILE]: changed }), { base, committed: true });
      expect([r.code, codesOf(r)]).toEqual([1, [`binding_gyp_changed:${FILE}`]]);
      expect(r.out).toContain(`${SUMMARY}${FILE}`);
    }
    const reformatted = scenario((dir) => write(dir, { [FILE]: `\uFEFF${GYP.replace(/\n/g, "\r\n")}` }), { base });
    expect([reformatted.code, codesOf(reformatted)]).toEqual([0, []]);
    const untouched = scenario(() => {}, { base, committed: true });
    expect([untouched.code, codesOf(untouched), jsonOf(untouched).change_class]).toEqual([0, [], "E0"]);
    const removed = scenario((dir) => rmSync(join(dir, FILE)), { base, committed: true });
    expect([removed.code, codesOf(removed), jsonOf(removed).findings[0].severity]).toEqual([0, [`binding_gyp_removed:${FILE}`], "info"]);
    expect(removed.out).not.toContain(SUMMARY);
  });

  describe("en uendret fil som blir aktiv er et funn", () => {
    const base = (scripts) => withApp({ "apps/web/package.json": app(scripts), [FILE]: GYP });
    const edit = (scripts) => (dir) => write(dir, { "apps/web/package.json": app(scripts) });

    it.each(["install", "preinstall"])("pakken mister %s-skriptet: pnpm begynner å kjøre node-gyp rebuild", (hook) => {
      for (const [, committed] of MODES) {
        const r = scenario(edit(), { base: base({ [hook]: "echo trygg" }), committed });
        expect([r.code, codesOf(r)], String(committed)).toEqual([1, [`binding_gyp_activated:${FILE}`]]);
        expect(r.out).toContain(`${SUMMARY}${FILE}`);
      }
    });

    it("et tomt skript teller som fjernet (pnpm ser på sannhetsverdien)", () => {
      const r = scenario(edit({ install: "" }), { base: base({ install: "echo trygg" }), committed: true });
      expect([r.code, codesOf(r)]).toEqual([1, [`binding_gyp_activated:${FILE}`]]);
      expect(jsonOf(r).changed[0].verdict.flags).toContain("install_script_changed:install");
    });

    it("mappen får sin første package.json: pakken (og dermed node-gyp) oppstår", () => {
      const r = scenario((dir) => write(dir, { "apps/web/package.json": app() }), { base: baseFiles({ [FILE]: GYP }), committed: true });
      expect([r.code, codesOf(r)]).toEqual([1, [`binding_gyp_activated:${FILE}`]]);
    });

    it("roten regnes på samme måte", () => {
      const rootBase = baseFiles({ "package.json": { ...pkg({ zod: "^3.25.0" }), scripts: { install: "echo trygg" } }, "binding.gyp": GYP });
      const r = scenario((dir) => write(dir, { "package.json": pkg({ zod: "^3.25.0" }) }), { base: rootBase, committed: true });
      expect([r.code, codesOf(r)]).toEqual([1, ["binding_gyp_activated:binding.gyp"]]);
    });

    it.each([
      ["pakken var aktiv fra før (ingen skript) og får en ny avhengighet", undefined, (dir) => write(dir, { "apps/web/package.json": app(undefined, { dependencies: { zod: "^3.25.0" } }) })],
      ["pakken beholder ett av de to skriptene", { install: "echo a", preinstall: "echo b" }, edit({ preinstall: "echo b" })],
      ["skriptet endres, men står der", { install: "echo a" }, edit({ install: "echo c" })],
      ["pakken får et install-skript (det har eget funn)", undefined, edit({ install: "echo a" })]
    ])("%s: ingen gyp-funn", (_label, scripts, change) => {
      const r = scenario(change, { base: base(scripts), committed: true });
      expect(codesOf(r).filter((c) => c.startsWith("binding_gyp_"))).toEqual([]);
    });

    it("en package.json i en annen mappe aktiverer ikke filen", () => {
      // roten har et install-skript, så ingen andre pakker gjør mappen aktiv av seg selv
      const guarded = baseFiles({ "package.json": { ...pkg({ zod: "^3.25.0" }), scripts: { install: "echo trygg" } }, [FILE]: GYP });
      const r = scenario((dir) => write(dir, { "apps/other/package.json": app() }), { base: guarded, committed: true });
      expect([r.code, codesOf(r)]).toEqual([0, []]);
    });
  });
});

describe("dependency-check: en git-submodul AVVISES (innholdet ligger ikke i repoet og kan ikke kontrolleres)", () => {
  const SHA = "1".repeat(40);
  const git = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  /** Gitlink rett i indeksen (uten nettverk og uten et eksternt repo); den tomme mappen gjør at `git add -A` beholder den. */
  const link = (dir, path) => {
    mkdirSync(join(dir, path), { recursive: true });
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${SHA},${path}`);
  };
  const SUMMARY = "AVVIST (git-submodul): ";
  const MODES = [["arbeidstreet", false], ["en head-ref", true]];

  it.each(MODES)("ny submodul i %s: exit 1, eget funn og egen sammendragslinje", (_label, committed) => {
    const r = scenario((dir) => link(dir, "modules/evil"), { committed });
    expect([r.code, codesOf(r)]).toEqual([1, ["tracked_submodule:modules/evil"]]);
    expect(jsonOf(r)).toMatchObject({ exit_code: 1, ok: false, change_class: "E2", supply_changed: true, rejected: ["modules/evil"], owner_review: [] });
    expect(r.out).toContain(`${SUMMARY}modules/evil\n`);
    expect(r.out).not.toContain("legitimasjon i .npmrc");
    expect(r.out).not.toContain("innsjekket node_modules)");
    expect(r.all).not.toContain(SHA);
  });

  it.each(MODES)("en eksisterende pakkemappe byttes med en submodul i %s: avvist", (_label, committed) => {
    const base = baseFiles({ "apps/web/package.json": pkg({ zod: "^3.25.0" }) });
    const r = scenario((dir) => {
      git(dir, "rm", "-r", "-q", "--", "apps/web");
      link(dir, "apps/web");
    }, { base, committed });
    expect([r.code, codesOf(r)]).toEqual([1, ["tracked_submodule:apps/web"]]);
    expect(r.out).toContain(`${SUMMARY}apps/web\n`);
  });

  it("en submodul som alt ligger i basen avvises fortsatt; en PR som fjerner den er ren; en vanlig mappe eller symlenke er ingen submodul", () => {
    const dir = gitRepo(baseFiles());
    link(dir, "vendor/x");
    git(dir, "commit", "-q", "-m", "submodul i basen");
    git(dir, "branch", "-f", "base");
    const same = cli(dir, "--json");
    expect([same.code, codesOf(same)]).toEqual([1, ["tracked_submodule:vendor/x"]]);
    git(dir, "rm", "-q", "--cached", "vendor/x");
    git(dir, "commit", "-q", "-m", "fjern");
    const gone = cli(dir, "--head", "HEAD", "--json");
    expect([gone.code, codesOf(gone)]).toEqual([0, []]);
    const plain = scenario((d) => {
      write(d, { "vendor/y/file": "x\n" });
      symlinkSync("y", join(d, "vendor/z"));
    }, { committed: true });
    // Symlenken har sitt eget funn; verken den eller den vanlige mappen regnes som submodul.
    expect([plain.code, codesOf(plain)]).toEqual([1, ["symlink_added:vendor/z"]]);
  });
});

describe("dependency-check: .corepack.env (corepack leser den og bruker COREPACK_*-verdiene, bl.a. register og signaturnøkler)", () => {
  const ENV = `COREPACK_NPM_REGISTRY=https://${HOST}/\n`;
  const SUMMARY = "KREVER EIERENS OPPMERKSOMHET (.corepack.env, corepack bruker COREPACK_*-verdiene): ";

  it.each([".corepack.env", "apps/web/.corepack.env", ".Corepack.ENV", ".corepack.env."])("ny %s: exit 1 med eget funn og egen sammendragslinje; innholdet skrives aldri", (path) => {
    const r = scenario((dir) => write(dir, { [path]: ENV }), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, [`corepack_env_added:${path}`]]);
    expect(jsonOf(r)).toMatchObject({ owner_review: [path], change_class: "E2", supply_changed: true });
    expect(r.out).toContain(`${SUMMARY}${path}\n`);
    expect(r.out).not.toContain("(lockfil, workspace, .npmrc, pnpmfile eller .yarnrc)");
    expect(r.all).not.toContain(HOST);
  });

  it.each(MODES_ALL)("endret i %s: exit 1", (_label, committed) => {
    const r = scenario((dir) => write(dir, { ".corepack.env": "COREPACK_INTEGRITY_KEYS=0\n" }), { base: baseFiles({ ".corepack.env": ENV }), committed });
    expect([r.code, codesOf(r)]).toEqual([1, ["corepack_env_changed:.corepack.env"]]);
  });

  it("fjernet er informasjon; en fil som bare ligner på navnet får ikke corepack-regelen", () => {
    const base = baseFiles({ ".corepack.env": ENV });
    const removed = scenario((dir) => rmSync(join(dir, ".corepack.env")), { base });
    expect([removed.code, codesOf(removed)]).toEqual([0, ["corepack_env_removed:.corepack.env"]]);
    const alike = scenario((dir) => write(dir, { "docs/.corepack.env.example": ENV }), { committed: true });
    expect([alike.code, codesOf(alike)]).toEqual([0, []]);
    // WP-EV7: en vanlig env-fil som setter registeroppsett fanges av byggfilregelen (den kan lastes av et skript eller en Dockerfile).
    const sourced = scenario((dir) => write(dir, { "corepack.env": ENV }), { committed: true });
    expect([sourced.code, codesOf(sourced)]).toEqual([1, ["build_registry_override:corepack.env:1"]]);
  });

  // corepack leser filen med `util.parseEnv`. Den fjerner CR, så en ensom CR er IKKE et linjeskift, og et ledende BOM blir en del av første nøkkel: porten sammenligner derfor råteksten.
  const BOM = String.fromCharCode(0xfeff);
  it.each(MODES_ALL)("en endring parseEnv leser ulikt er en endring i %s (ensom CR, BOM, mellomrom i en flerlinjet sitert verdi)", (_label, committed) => {
    const quoted = (spaces) => `COREPACK_NPM_REGISTRY="https://${HOST}/${spaces}\n"\n`;
    for (const [name, before, after] of [
      ["ensom CR blir linjeskift", `# c\r${ENV}`, `# c\n${ENV}`],
      ["ledende BOM fjernes", `${BOM}${ENV}`, ENV],
      ["mellomrom til slutt inne i sitatene", quoted(""), quoted("  ")]
    ]) {
      expect(parseEnv(before), name).not.toEqual(parseEnv(after));
      const r = scenario((dir) => write(dir, { ".corepack.env": after }), { base: baseFiles({ ".corepack.env": before }), committed });
      expect([r.code, codesOf(r)], name).toEqual([1, ["corepack_env_changed:.corepack.env"]]);
      expect(r.all, name).not.toContain(HOST);
    }
  });

  it.each([
    ["CRLF i stedet for LF", `${ENV.trimEnd()}\r\n`],
    ["mellomrom til slutt", `${ENV.trimEnd()}  \n`],
    ["en ekstra tom linje", `${ENV}\n`],
    ["et ledende BOM legges til", `${BOM}${ENV}`]
  ])("også en endring uten eller med liten virkning er en endring (%s): porten sammenligner råteksten", (_label, after) => {
    const r = scenario((dir) => write(dir, { ".corepack.env": after }), { base: baseFiles({ ".corepack.env": ENV }) });
    expect([r.code, codesOf(r)]).toEqual([1, ["corepack_env_changed:.corepack.env"]]);
  });
});

describe("dependency-check: pnpm-lock.yaml og pnpm-workspace.yaml andre steder enn de to i roten", () => {
  // Gyldige filer med det som ville gitt funn i roten: porten tolker dem ikke, den ber eieren se på dem (samme behandling som npm-lockfilene).
  const LOCK = lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "p@1.0.0": res({ integrity: INTEGRITY(2), tarball: `https://${HOST}/p.tgz` }) });
  const WS = 'packages:\n  - "x/*"\nonlyBuiltDependencies:\n  - p\n';
  const SUMMARY = "KREVER EIERENS OPPMERKSOMHET (lockfil, workspace, .npmrc, pnpmfile eller .yarnrc): ";

  it.each([
    ["PNPM-LOCK.yaml", LOCK],
    ["Pnpm-Workspace.yaml", WS],
    ["apps/web/pnpm-lock.yaml", LOCK],
    ["apps/web/pnpm-workspace.yaml", WS],
    ["apps/web/Pnpm-Lock.YAML.", LOCK]
  ])("ny %s: exit 1 med eget funn; innholdet tolkes og skrives aldri", (path, text) => {
    const r = scenario((dir) => write(dir, { [path]: text }), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, [`pnpm_file_added:${path}`]]);
    expect(jsonOf(r)).toMatchObject({ owner_review: [path], change_class: "E2", supply_changed: true, packages_added: [] });
    expect(r.out).toContain(`${SUMMARY}${path}\n`);
    expect(r.all).not.toContain(HOST);
  });

  it.each(MODES_ALL)("endret i %s: exit 1; kun CRLF og BOM er ingen endring; fjernet er informasjon", (_label, committed) => {
    const PATH = "apps/web/pnpm-lock.yaml";
    const base = baseFiles({ [PATH]: LOCK });
    const run = (change) => scenario(change, { base, committed });
    const changed = run((dir) => write(dir, { [PATH]: `${LOCK}\n# x\n` }));
    expect([changed.code, codesOf(changed)]).toEqual([1, [`pnpm_file_changed:${PATH}`]]);
    const same = run((dir) => write(dir, { [PATH]: `${String.fromCharCode(0xfeff)}${LOCK.replace(/\n/g, "\r\n")}` }));
    expect([same.code, codesOf(same)]).toEqual([0, []]);
    const removed = run((dir) => rmSync(join(dir, PATH)));
    expect([removed.code, codesOf(removed)]).toEqual([0, [`pnpm_file_removed:${PATH}`]]);
  });

  it("rotens to filer behandles som før, og filer som bare ligner på navnet gir ingen funn", () => {
    const root = scenario(lockAs({ "x@1.0.0": res({ integrity: INTEGRITY(2) }) }), { committed: true });
    expect(codesOf(root)).toEqual(["lockfile_only_change"]);
    const ws = scenario((dir) => write(dir, { "pnpm-workspace.yaml": `${WORKSPACE}catalog:\n  zod: ^3.25.0\n` }), { committed: true });
    expect(codesOf(ws)).toEqual(["workspace_section_changed:catalog"]);
    const alike = scenario((dir) => write(dir, { "pnpm-lock.yml": LOCK, "docs/pnpm-lock.yaml.md": LOCK, "my-pnpm-workspace.yaml": WS }), { committed: true });
    expect([alike.code, codesOf(alike)]).toEqual([0, []]);
  });
});

describe("dependency-check: package-lock.json og npm-shrinkwrap.json (npm ci installerer nøyaktig det de sier)", () => {
  const lock = (host) => `${JSON.stringify({ name: "t", lockfileVersion: 3, packages: { "node_modules/a": { version: "1.0.0", resolved: `https://${host}/a/-/a-1.0.0.tgz` } } }, null, 2)}\n`;
  const SUMMARY = "KREVER EIERENS OPPMERKSOMHET (package-lock.json/npm-shrinkwrap.json, npm ci installerer det de sier): ";
  const PATH = "infra/job-runner/tool/package-lock.json";

  it.each(["package-lock.json", PATH, "npm-shrinkwrap.json", "apps/web/Npm-Shrinkwrap.JSON", "package-lock.json."])("ny %s: exit 1 med eget funn og egen sammendragslinje; innholdet skrives aldri", (path) => {
    const r = scenario((dir) => write(dir, { [path]: lock(HOST) }), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, [`npm_lockfile_added:${path}`]]);
    expect(jsonOf(r)).toMatchObject({ owner_review: [path], change_class: "E2", supply_changed: true });
    expect(r.out).toContain(`${SUMMARY}${path}\n`);
    expect(r.out).not.toContain("(lockfil, workspace, .npmrc, pnpmfile eller .yarnrc)");
    expect(r.all).not.toContain(HOST);
  });

  it.each(MODES_ALL)("endret vert for samme pakke i %s: exit 1", (_label, committed) => {
    const r = scenario((dir) => write(dir, { [PATH]: lock(HOST) }), { base: baseFiles({ [PATH]: lock("registry.npmjs.org") }), committed });
    expect([r.code, codesOf(r)]).toEqual([1, [`npm_lockfile_changed:${PATH}`]]);
    expect(r.all).not.toContain(HOST);
  });

  it("kun CRLF og BOM er ingen endring; fjernet er informasjon; en fil som bare ligner på navnet gir ingen funn", () => {
    const base = baseFiles({ [PATH]: lock("registry.npmjs.org") });
    const same = scenario((dir) => write(dir, { [PATH]: `${String.fromCharCode(0xfeff)}${lock("registry.npmjs.org").replace(/\n/g, "\r\n")}` }), { base });
    expect([same.code, codesOf(same)]).toEqual([0, []]);
    const removed = scenario((dir) => rmSync(join(dir, PATH)), { base });
    expect([removed.code, codesOf(removed)]).toEqual([0, [`npm_lockfile_removed:${PATH}`]]);
    const alike = scenario((dir) => write(dir, { "my-package-lock.json": lock(HOST), "docs/package-lock.json.md": lock(HOST), "package-lock.yaml": "x\n" }), { committed: true });
    expect([alike.code, codesOf(alike)]).toEqual([0, []]);
  });
});

describe("dependency-check: en arbeidsområdepakke uten avhengigheter (tom importør) er ikke en lockfil endret alene", () => {
  const PACKAGES = { "zod@3.25.76": res({ integrity: INTEGRITY(1) }) };
  const ROOT_ONLY = lockText(PACKAGES);
  const withImporters = (...dirs) => lockText(PACKAGES, { extra: dirs.map((d) => `\n  ${d}: {}`).join("\n") });
  const PKG = { name: "@p/m", version: "0.0.0", private: true };
  const withMember = () => baseFiles({ "modules/a/package.json": PKG, "pnpm-lock.yaml": withImporters("modules/a") });

  it.each(MODES_ALL)("ny, fjernet og flyttet pakke i %s: exit 0 uten funn", (_label, committed) => {
    const added = scenario((dir) => write(dir, { "modules/a/package.json": PKG, "pnpm-lock.yaml": withImporters("modules/a") }), { committed });
    expect([added.code, codesOf(added)]).toEqual([0, []]);
    expect(jsonOf(added)).toMatchObject({ change_class: "E2", supply_changed: true });
    const removed = scenario((dir) => {
      rmSync(join(dir, "modules/a/package.json"));
      write(dir, { "pnpm-lock.yaml": ROOT_ONLY });
    }, { base: withMember(), committed });
    expect([removed.code, codesOf(removed)]).toEqual([0, []]);
    const moved = scenario((dir) => {
      rmSync(join(dir, "modules/a/package.json"));
      write(dir, { "modules/b/package.json": PKG, "pnpm-lock.yaml": withImporters("modules/b") });
    }, { base: withMember(), committed });
    expect([moved.code, codesOf(moved)]).toEqual([0, []]);
  });

  it.each([
    ["importøren har ingen package.json", { "pnpm-lock.yaml": withImporters("modules/a") }],
    ["mappen er ikke med i arbeidsområdet", { "tools/a/package.json": PKG, "pnpm-lock.yaml": withImporters("tools/a") }],
    ["en pakke kommer med i lockfilen samtidig", { "modules/a/package.json": PKG, "pnpm-lock.yaml": lockText({ ...PACKAGES, "left-pad@1.3.0": res({ integrity: INTEGRITY(4) }) }, { extra: "\n  modules/a: {}" }) }],
    ["importøren har en avhengighet package.json ikke har", { "modules/a/package.json": PKG, "pnpm-lock.yaml": lockText(PACKAGES, { extra: "\n  modules/a:\n    dependencies:\n      zod:\n        specifier: ^3.25.0\n        version: 3.25.76" }) }],
    ["bare blanke linjer", { "pnpm-lock.yaml": ROOT_ONLY.replace("packages:", "\npackages:") }]
  ])("%s: fortsatt lockfile_only_change", (_name, files) => {
    const r = scenario((dir) => write(dir, files), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, ["lockfile_only_change"]]);
  });

  it("importøren er ny for en pakke som alt fantes, eller borte mens pakken består: fortsatt lockfile_only_change", () => {
    const late = scenario((dir) => write(dir, { "pnpm-lock.yaml": withImporters("modules/a") }), { base: baseFiles({ "modules/a/package.json": PKG, "pnpm-lock.yaml": ROOT_ONLY }) });
    expect([late.code, codesOf(late)]).toEqual([1, ["lockfile_only_change"]]);
    const gone = scenario((dir) => write(dir, { "pnpm-lock.yaml": ROOT_ONLY }), { base: withMember() });
    expect([gone.code, codesOf(gone)]).toEqual([1, ["lockfile_only_change"]]);
  });
});

describe("dependency-check: et navn med kontrolltegn skrives med JSON.stringify (aldri en ny linje eller en ::-kommando fra et navn)", () => {
  const ESC = String.fromCharCode(27);
  const LS = String.fromCharCode(0x2028);
  const quoted = (name) => JSON.stringify(name).split(LS).join("\\u2028");

  it("lenker, mapper, avhengigheter og lockfilnavn med linjeskift, CR, ESC og U+2028 (hver linjetype i rapporten)", () => {
    const weird = (name) => `v\n::error::${name}`;
    const link = `docs/a\n::error::l${ESC}[2J`;
    const npmrc = `apps/w\r::warning::n/.npmrc`;
    const manifest = `modules/p${LS}::notice::q/package.json`;
    const dep = "n\n::error::dep";
    const locked = "x\n::error::y@1.0.0";
    const files = [".corepack.env", "package-lock.json", "binding.gyp", "x.gypi", ".pnpmfile.cjs"].map((file) => `${weird(file)}/${file}`);
    const dir = gitRepo(baseFiles());
    write(dir, {
      ...Object.fromEntries(files.map((path) => [path, "{}\n"])),
      [npmrc]: `${KEY}=${SECRET}\n`,
      [manifest]: { name: "p", dependencies: { [dep]: "git+https://git.example/p.git" } },
      [`${weird("manager")}/package.json`]: { name: "m", packageManager: "pnpm@latest" },
      [`${weird("nm")}/node_modules/a/i.js`]: "x\n",
      "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }) })
        .replace("packages:\n\n", `packages:\n\n  ${JSON.stringify(locked)}:\n    resolution: {integrity: ${INTEGRITY(4)}}\n\n`)
        .replace("snapshots:\n\n", `snapshots:\n\n  ${JSON.stringify(locked)}: {}\n\n`)
    });
    mkdirSync(join(dir, dirname(link)), { recursive: true });
    symlinkSync("x", join(dir, link));
    mkdirSync(join(dir, weird("sub")), { recursive: true });
    gitIn(dir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${weird("sub")}`);
    commitAll(dir);
    const r = cli(dir, "--head", "HEAD");
    expect(r.code).toBe(1);
    expect(r.all).not.toContain(SECRET);
    expect(r.out.split(/\r\n|\r|\n|\u2028/).filter((line) => line.trimStart().startsWith("::"))).toEqual([]);
    for (const forbidden of [ESC, LS, "\r"]) expect(r.out, JSON.stringify(forbidden)).not.toContain(forbidden);
    for (const name of [...files, link, npmrc, manifest, locked, weird("sub"), `${weird("nm")}/node_modules`, `${weird("manager")}/package.json`]) expect(r.out, JSON.stringify(name)).toContain(quoted(name));
    expect(r.out).toContain(quoted(`non_registry_source:${dep}`));
  });

  it("den eldre kommandoformen ##[…], som virker hvor som helst i en linje, skrives aldri (heller ikke i --json)", () => {
    const npmrc = "docs/##[error]x/.npmrc";
    const dir = gitRepo(baseFiles());
    write(dir, { [npmrc]: "save-exact=true\n" });
    commitAll(dir);
    const r = cli(dir, "--head", "HEAD", "--json");
    expect([r.code, r.all.includes("##[")]).toEqual([1, false]);
    expect(r.out).toContain(quoted(npmrc).replace("##[", "##\\u005b"));
    expect(JSON.parse(r.out.trim().split("\n").at(-1)).owner_review).toContain(npmrc);
    const broken = scenario((d) => write(d, { "modules/##[error]y/package.json": "{" }), { committed: true });
    expect([broken.code, broken.all.includes("##[")]).toEqual([2, false]);
  });

  it("også feilmeldingen på stderr (her: ugyldig JSON i en mappe med U+2028 i navnet)", () => {
    const r = scenario((dir) => write(dir, { [`modules/e${LS}f/package.json`]: "{" }), { committed: true });
    expect([r.code, r.err.includes(LS), r.err.includes("\\u2028")]).toEqual([2, false, true]);
  });

  it("--json skriver også DEL, C1 og U+2028/U+2029 som escape, og tolkes til samme navn", () => {
    const codes = [0x7f, 0x85, 0x9b, 0x2028, 0x2029];
    const path = `docs/a${codes.map((c) => String.fromCharCode(c)).join("b")}c/.npmrc`;
    const r = scenario((dir) => write(dir, { [path]: "save-exact=true\n" }), { committed: true });
    expect(r.code).toBe(1);
    for (const c of codes) expect(r.all.includes(String.fromCharCode(c)), c.toString(16)).toBe(false);
    const json = r.out.trim().split("\n").at(-1);
    for (const escaped of ["\\u007f", "\\u0085", "\\u009b", "\\u2028", "\\u2029"]) expect(json, escaped).toContain(escaped);
    expect(jsonOf(r).owner_review).toEqual([path]);
  });

  it("et FJERNET pakkenavn i lockfilen skrives også trygt (ingen ny linje og ingen ::-kommando)", () => {
    const gone = "x\n::error::gone@1.0.0";
    const LOCK = lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }) });
    const withGone = LOCK.replace("packages:\n\n", `packages:\n\n  ${JSON.stringify(gone)}:\n    resolution: {integrity: ${INTEGRITY(4)}}\n\n`).replace("snapshots:\n\n", `snapshots:\n\n  ${JSON.stringify(gone)}: {}\n\n`);
    const r = scenario((dir) => write(dir, { "pnpm-lock.yaml": LOCK }), { base: baseFiles({ "pnpm-lock.yaml": withGone }), committed: true });
    expect([r.code, jsonOf(r).packages_removed]).toEqual([1, [gone]]);
    expect(r.out).toContain(`  fjernet: ${quoted(gone)}\n`);
    expect(r.out.split(/\r\n|\r|\n/).filter((line) => line.trimStart().startsWith("::"))).toEqual([]);
  });
});

describe("dependency-check: et stinavn som ikke er gyldig UTF-8 kan ikke analyseres (exit 2, aldri «slettet»)", () => {
  const badDir = (dir) => Buffer.concat([Buffer.from(`${dir}/apps/`), Buffer.from([0xff])]);
  const plant = (dir) => {
    mkdirSync(join(dir, "apps"), { recursive: true });
    mkdirSync(badDir(dir));
    writeFileSync(Buffer.concat([badDir(dir), Buffer.from("/.npmrc")]), `registry=https://${HOST}/\n`);
  };

  it.each(MODES_ALL)("i %s: exit 2 og ingen rapport", (_label, committed) => {
    const r = scenario(plant, { committed });
    expect([r.code, r.out]).toEqual([2, ""]);
    expect(r.err).toContain("stinavnet er ikke gyldig UTF-8");
    expect(r.all).not.toContain(HOST);
  });

  it("et gyldig navn som begynner med U+FEFF beholdes uendret (dekodingen fjerner ingen BOM)", () => {
    const path = `${String.fromCharCode(0xfeff)}x/.npmrc`;
    const r = scenario((dir) => write(dir, { [path]: "save-exact=true\n" }), { committed: true });
    expect([r.code, codesOf(r)]).toEqual([1, [`npmrc_added:${path}`]]);
  });

  it("også når navnet bare står i basen (head har ikke filen)", () => {
    const dir = gitRepo(baseFiles());
    plant(dir);
    commitAll(dir, "bad");
    gitIn(dir, "branch", "-f", "base");
    rmSync(Buffer.concat([badDir(dir), Buffer.from("/.npmrc")]));
    commitAll(dir);
    const r = cli(dir, "--head", "HEAD", "--json");
    expect(r.code).toBe(2);
    expect(r.err).toContain("stinavnet er ikke gyldig UTF-8");
  });
});

describe("dependency-check: kobling, utdata og ingen nettverk", () => {
  const source = (path) => readFileSync(join(ROOT, path), "utf8");
  it("toppkommentaren og --help sier nøyaktig hva som er koblet (port i gates.json; Actions først når eieren slår det på), og ikke det gamle", () => {
    const top = source("ops/evolution/dependency-check.ts").split("\n").slice(0, 32).join("\n");
    expect(top).toContain("port i `config/ci/gates.json`");
    expect(top).toContain("kjører i GitHub Actions først når eieren slår Actions på");
    expect(top).toContain("INGEN registeroppslag");
    expect(top).not.toMatch(/ikke koblet til ci/i);
    const help = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", SCRIPT, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Port i config/ci/gates.json");
    expect(help.stdout).toContain("kjører i GitHub Actions først når eieren slår Actions på");
    expect(help.stdout).not.toMatch(/ikke koblet til ci/i);
    expect(help.stdout).toContain("binding.gyp");
    expect(help.stdout).toContain("git-submoduler");
    expect(help.stdout).toContain("*.gypi");
    expect(help.stdout).toContain("symlenker");
    for (const name of [".corepack.env", "package-lock.json", "npm-shrinkwrap.json"]) expect(help.stdout, name).toContain(name);
  });
  it("kildefilene har ingen nettverkskonstruksjoner (ingen registeroppslag)", () => {
    const forbidden = [/\bfetch\s*\(/, /node:(?:https?|net|dns|tls|dgram|http2)\b/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\brequire\s*\(\s*["'](?:https?|net|dns|tls)["']/];
    const pure = ["ops/evolution/supply-files.ts", "ops/evolution/lockfile.ts", "ops/evolution/lockfile-yaml.ts", "ops/evolution/build-files.ts", "ops/evolution/redact.ts"];
    const lookalikeModule = "modules/self-modification/src/evolution/supply-chain.ts";
    for (const path of [...pure, "ops/evolution/dependency-check.ts", lookalikeModule]) {
      for (const re of forbidden) expect(source(path), `${path} ${re}`).not.toMatch(re);
    }
    // de rene modulene bruker kun hverandre, node:path og navnelikhetsfunksjonen (ingen fil-, prosess- eller nettverkstilgang); den modulen bruker kun en TYPE-import (porten skal ikke ha avhengigheter, HIGH-2)
    for (const [path, allowed] of [...pure.map((p) => [p, ["./lockfile.ts", "./lockfile-yaml.ts", "./supply-files.ts", "./build-files.ts", "node:path", `../../${lookalikeModule}`]]), [lookalikeModule, ["../constitution.ts"]]]) {
      const imports = [...source(path).matchAll(/^(?:import|export)\b[^\n]*?\bfrom\s+"([^"]+)"/gm)].map((m) => m[1]);
      for (const from of imports) expect(allowed, `${path} ${from}`).toContain(from);
    }
    expect(source(lookalikeModule)).not.toMatch(/^import\b(?!\s+type\b)/m);
    expect(source("ops/evolution/supply-files.ts")).not.toMatch(/require\s*\(/);
  });
  it("--json har de nye feltene med riktig form", () => {
    const j = jsonOf(scenario(lockAs({ "x@1.0.0": res({ integrity: INTEGRITY(2) }) })));
    expect(Object.keys(j).sort()).toEqual(["change_class", "changed", "exit_code", "findings", "ok", "owner_review", "packages_added", "packages_removed", "rejected", "supply_analyzed", "supply_changed"]);
    expect(j.findings[0]).toEqual({ code: "lockfile_only_change", path: "pnpm-lock.yaml", severity: "owner_review", detail: expect.any(String) });
  });
});
