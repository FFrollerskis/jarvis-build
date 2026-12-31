import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INTEGRITY, baseFiles, commitAll, gitRepo, lockText, pkg, res, write } from "../../evolution/test/supply-fixtures.mjs";
import { DEFAULT_ALLOWLIST, currentPlatform, parseAllowlist, run } from "../install-scripts.ts";

/** WP-EV7: hvilke avhengigheter kjører kode ved installasjon. Syntetiske pakker i et midlertidig tre med pnpms isolerte oppsett; ingen nettverk, ingen installasjon. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = join(REPO, "ops/supply/install-scripts.ts");
const integrity = (seed) => `sha512-${Buffer.from(seed).toString("base64")}`;
const PLATFORM = currentPlatform();
const OTHER_OS = PLATFORM.os === "darwin" ? "win32" : "darwin";

function lock({ deps = ["native-thing", "plain"], extra = [], snapshots = [], packages = [] } = {}) {
  const out = ["lockfileVersion: '9.0'", "", "importers:", "", "  .:", "    dependencies:"];
  for (const d of deps) out.push(`      ${d}:`, "        specifier: ^1.0.0", "        version: 1.0.0");
  out.push(...extra, "", "packages:", "");
  for (const d of deps) out.push(`  ${d}@1.0.0:`, `    resolution: {integrity: ${integrity(d)}}`, "");
  out.push(...packages, "snapshots:", "");
  for (const d of deps) out.push(`  ${d}@1.0.0: {}`, "");
  out.push(...snapshots);
  return out.join("\n");
}

const allow = (...entries) => JSON.stringify({ schema: "ci-install-scripts/v1", entries }, null, 2);
const entry = (name, hooks = ["postinstall"], version = "1.0.0") => ({ name, version, hooks, reason: "syntetisk" });

/** Et utsjekket tre med lockfil, liste og «installerte» pakker i pnpms isolerte oppsett. */
function tree({ lockfile = lock(), allowlist = allow(entry("native-thing")), packages = { "native-thing": { scripts: { postinstall: "node x.js" } }, plain: {} }, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "install-scripts-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const put = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === "string" ? content : JSON.stringify(content));
  };
  put("pnpm-lock.yaml", lockfile);
  put("package.json", { name: "acme" });
  if (allowlist !== null) put(DEFAULT_ALLOWLIST, allowlist);
  for (const [name, manifest] of Object.entries(packages)) put(`node_modules/.pnpm/${name}@1.0.0/node_modules/${name}/package.json`, { name, version: "1.0.0", ...manifest });
  for (const [path, content] of Object.entries(files)) put(path, content);
  return dir;
}

function check(dir, ...args) {
  const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, "--cwd", dir, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const withTree = (options, body) => {
  const dir = tree(options);
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("install-scripts: utskriften", () => {
  it("legitimasjon i en lockfil-URL, også slik pnpm skriver den i mappenavnet, vises aldri", () => {
    const secret = ["passord", "-", "7654321"].join("");
    const url = `https://bruker:${secret}@pkg.example.invalid/x.tgz`;
    const lockfile = lock({
      deps: ["plain"],
      extra: ["      remote:", `        specifier: ${url}`, `        version: remote@${url}`],
      packages: [`  'remote@${url}':`, `    resolution: {tarball: ${url}}`, ""],
      snapshots: [`  'remote@${url}': {}`, ""]
    });
    const dir = `remote@https+++bruker+${secret}@pkg.example.invalid+x.tgz`;
    withTree({ lockfile, allowlist: allow(), packages: { plain: {} }, files: { [`node_modules/.pnpm/${dir}/node_modules/remote/package.json`]: { name: "andre", version: "9.0.0", scripts: { postinstall: "node x.js" } } } }, (tmp) => {
      const r = check(tmp);
      expect(r.code).toBe(1);
      expect(r.out).toContain("not_inspected:remote@https://***@pkg.example.invalid");
      expect(r.out).toContain("manifest_mismatch:node_modules/.pnpm/remote@https+++***@pkg.example.invalid");
      expect(r.out + r.err).not.toContain(secret);
      const asJson = check(tmp, "--json");
      expect(JSON.parse(asJson.out.slice(asJson.out.indexOf("\n{") + 1)).findings.map((f) => f.code)).toContain("not_inspected:remote@https://***@pkg.example.invalid/x.tgz");
      expect(asJson.out + asJson.err).not.toContain(secret);
    });
  });

  it("--json skriver verken legitimasjon, kontrolltegn eller eldre CI-kommandoform, heller ikke i listen over uinspiserte pakker", () => {
    const secret = ["passord", "-", "1357913"].join("");
    const url = `https://bruker:${secret}@pkg.example.invalid/y.tgz`;
    const lockfile = lock({
      deps: ["plain"],
      extra: ["    optionalDependencies:", "      other:", `        specifier: ${url}`, `        version: other@${url}`],
      packages: [`  'other@${url}':`, `    resolution: {tarball: ${url}}`, `    os: [${OTHER_OS}]`, ""],
      snapshots: [`  'other@${url}':`, "    optional: true", ""]
    });
    withTree({ lockfile, allowlist: allow(), packages: { plain: {} } }, (tmp) => {
      const r = check(tmp, "--json");
      const report = JSON.parse(r.out.slice(r.out.indexOf("\n{") + 1));
      expect(report.skipped).toEqual(["other@https://***@pkg.example.invalid/y.tgz"]);
      expect(r.out + r.err).not.toContain(secret);
    });
  });
});

describe("install-scripts: det listen dekker", () => {
  it("pakker med skript som står i listen (samme versjon og samme kroker) gir exit 0", () => {
    withTree({}, (dir) => {
      const r = check(dir);
      expect(r.code).toBe(0);
      expect(r.out).toContain("native-thing@1.0.0 (postinstall)");
    });
  });
});

describe("install-scripts: funn (exit 1)", () => {
  it.each([
    ["ikke i listen", { allowlist: allow() }, "script_not_allowed:native-thing@1.0.0"],
    ["listet med en annen versjon", { allowlist: allow(entry("native-thing", ["postinstall"], "0.9.0")) }, "script_not_allowed:native-thing@1.0.0"],
    ["en ny krok på en listet pakke", { packages: { "native-thing": { scripts: { preinstall: "x", postinstall: "y" } }, plain: {} } }, "script_hooks_changed:native-thing@1.0.0"],
    ["listen påstår en krok pakken ikke har", { allowlist: allow(entry("native-thing", ["preinstall", "postinstall"])) }, "script_hooks_changed:native-thing@1.0.0"],
    ["installasjonsskript i en pakke ingen har listet", { packages: { "native-thing": { scripts: { postinstall: "x" } }, plain: { scripts: { install: "curl x" } } } }, "script_not_allowed:plain@1.0.0"],
    ["en pakke i lockfilen som ikke kan inspiseres", { packages: { "native-thing": { scripts: { postinstall: "x" } } } }, "not_inspected:plain@1.0.0"],
    ["en listet pakke som ikke finnes i noen lockfil", { allowlist: allow(entry("native-thing"), entry("gone")) }, "allowlist_stale:gone@1.0.0"],
    ["en listet pakke som er inspisert og ikke kjører noe (en forhåndsoppføring)", { allowlist: allow(entry("native-thing"), entry("plain")) }, "allowlist_stale:plain@1.0.0"],
    ["en listet npm-oppføring uten installasjonsskript", { allowlist: allow(entry("native-thing"), entry("quiet")), files: { "infra/job/package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/quiet": { version: "1.0.0" } } }) } }, "allowlist_stale:quiet@1.0.0"],
    ["en package.json som ikke kan leses", { files: { "node_modules/.pnpm/broken@1.0.0/node_modules/broken/package.json": "{" } }, "unreadable_manifest:"]
  ])("%s", (_label, options, code) => {
    withTree(options, (dir) => {
      const r = check(dir);
      expect(r.code).toBe(1);
      expect(r.out).toContain(code);
    });
  });

  it("krokene slås sammen over alle pakkemappene til samme versjon (peer-varianter), uansett rekkefølge", () => {
    const base = "node_modules/.pnpm/native-thing@1.0.0";
    const withHook = { name: "native-thing", version: "1.0.0", scripts: { postinstall: "x" } };
    const without = { name: "native-thing", version: "1.0.0" };
    for (const [first, second] of [[withHook, without], [without, withHook]]) {
      const files = { [`${base}/node_modules/native-thing/package.json`]: first, [`${base}_plain@1.0.0/node_modules/native-thing/package.json`]: second };
      withTree({ allowlist: allow(), packages: { plain: {} }, files }, (dir) => {
        const r = check(dir);
        expect(r.code).toBe(1);
        expect(r.out).toContain("script_not_allowed:native-thing@1.0.0");
      });
    }
  });

  it("binding.gyp uten install/preinstall er et implisitt install-skript; en .hooks-mappe teller også", () => {
    withTree({ allowlist: allow(), packages: { "native-thing": {}, plain: {} }, files: {
      "node_modules/.pnpm/native-thing@1.0.0/node_modules/native-thing/binding.gyp": "{}",
      "node_modules/.pnpm/plain@1.0.0/node_modules/plain/.hooks/postinstall": "#!/bin/sh\n"
    } }, (dir) => {
      const r = check(dir);
      expect(r.code).toBe(1);
      expect(r.out).toContain("script_not_allowed:native-thing@1.0.0: native-thing@1.0.0 kjører kode ved installasjon (install)");
      expect(r.out).toContain("script_not_allowed:plain@1.0.0: plain@1.0.0 kjører kode ved installasjon (hooks-dir)");
    });
    // en binding.gyp ved siden av et eget preinstall gir ikke et ekstra implisitt install-skript
    withTree({ allowlist: allow(entry("native-thing", ["preinstall"])), packages: { "native-thing": { scripts: { preinstall: "x" } }, plain: {} }, files: {
      "node_modules/.pnpm/native-thing@1.0.0/node_modules/native-thing/binding.gyp": "{}"
    } }, (dir) => expect(check(dir).code).toBe(0));
  });

  it("symlenker i pnpm-mappene følges ikke, og en mappe med en annen identitet gjør den ekte pakken uinspisert", () => {
    withTree({ packages: { "native-thing": { scripts: { postinstall: "x" } } } }, (dir) => {
      mkdirSync(join(dir, "node_modules/.pnpm/plain@1.0.0/node_modules"), { recursive: true });
      symlinkSync(join(dir, "node_modules/.pnpm/native-thing@1.0.0/node_modules/native-thing"), join(dir, "node_modules/.pnpm/plain@1.0.0/node_modules/plain"));
      const r = check(dir);
      expect(r.out).toContain("not_inspected:plain@1.0.0");
      expect(r.code).toBe(1);
    });
    withTree({ allowlist: allow(entry("native-thing")), packages: { "native-thing": { scripts: { postinstall: "x" } }, plain: {} } }, (dir) => {
      writeFileSync(join(dir, "node_modules/.pnpm/plain@1.0.0/node_modules/plain/package.json"), JSON.stringify({ name: "native-thing", version: "1.0.0", scripts: { postinstall: "evil" } }));
      const r = check(dir);
      expect(r.out).toContain("not_inspected:plain@1.0.0");
      expect(r.code).toBe(1);
    });
  });
});

describe("install-scripts: plattformfiltrerte pakker", () => {
  const packages = [`  other-os-native@1.0.0:`, `    resolution: {integrity: ${integrity("o")}}`, `    os: [${OTHER_OS}]`, "", `  child-of-other@1.0.0:`, `    resolution: {integrity: ${integrity("c")}}`, ""];
  const snapshots = ["  other-os-native@1.0.0:", "    optional: true", "    dependencies:", "      child-of-other: 1.0.0", "", "  child-of-other@1.0.0:", "    optional: true", ""];
  const lockfile = lock({ extra: ["    optionalDependencies:", "      other-os-native:", "        specifier: ^1.0.0", "        version: 1.0.0"], packages, snapshots });

  const excluded = lock({
    extra: ["    optionalDependencies:", "      not-here:", "        specifier: ^1.0.0", "        version: 1.0.0"],
    packages: ["  not-here@1.0.0:", `    resolution: {integrity: ${integrity("n")}}`, `    os: ['!${PLATFORM.os}']`, ""],
    snapshots: ["  not-here@1.0.0:", "    optional: true", ""]
  });

  it("en listet pakke som ikke installeres her kan ikke inspiseres og regnes ikke som foreldet", () => {
    withTree({ lockfile: excluded, allowlist: allow(entry("native-thing"), entry("not-here")) }, (dir) => {
      const r = check(dir);
      expect(r.code, r.out).toBe(0);
    });
  });

  it("en valgfri pakke som utelukker denne plattformen (`!os`) installeres ikke her", () => {
    withTree({ lockfile: excluded }, (dir) => {
      const r = check(dir, "--json");
      expect(r.code, r.out).toBe(0);
      expect(JSON.parse(r.out.slice(r.out.indexOf("\n{") + 1)).skipped).toEqual(["not-here@1.0.0"]);
    });
  });

  it("en valgfri pakke for en annen plattform, og det bare den trenger, installeres ikke her og gir ingen funn", () => {
    withTree({ lockfile }, (dir) => {
      const r = check(dir, "--json");
      expect(r.code).toBe(0);
      const json = JSON.parse(r.out.slice(r.out.indexOf("\n{") + 1));
      expect(json.skipped).toEqual(["child-of-other@1.0.0", "other-os-native@1.0.0"]);
      expect(json.findings).toEqual([]);
    });
  });
});

// pnpm 9 installerer en IKKE-valgfri avhengighet for en annen plattform likevel (med en advarsel), og pnpm velger mappenavnet ut fra lockfilen, ikke ut fra pakkens eget manifest.
describe("install-scripts: en ikke-valgfri pakke for en annen plattform installeres, og manifestet må høre til mappen pnpm valgte", () => {
  const helper = () => lock({
    extra: ["      native-helper:", "        specifier: ^1.0.0", "        version: 1.0.0"],
    packages: ["  native-helper@1.0.0:", `    resolution: {integrity: ${integrity("h")}}`, `    os: [${OTHER_OS}]`, ""],
    snapshots: ["  native-helper@1.0.0: {}", ""]
  });
  const AT = "node_modules/.pnpm/native-helper@1.0.0/node_modules/native-helper";
  const installed = (manifest) => ({ lockfile: helper(), files: { [`${AT}/package.json`]: manifest } });
  const json = (r) => JSON.parse(r.out.slice(r.out.indexOf("\n{") + 1));

  it("den må inspiseres: mangler den, er den uavklart", () => {
    withTree({ lockfile: helper() }, (dir) => {
      const r = check(dir, "--json");
      expect(r.code).toBe(1);
      expect(r.out).toContain("not_inspected:native-helper@1.0.0");
      expect(json(r).skipped).toEqual([]);
    });
  });

  it("uten listeoppføring stopper skriptet porten", () => {
    withTree(installed({ name: "native-helper", version: "1.0.0", scripts: { postinstall: "x" } }), (dir) => {
      const r = check(dir);
      expect(r.code).toBe(1);
      expect(r.out).toContain("script_not_allowed:native-helper@1.0.0");
    });
  });

  it.each([
    ["et annet navn og en annen versjon", { name: "totally-unrelated", version: "9.9.9", scripts: { postinstall: "x" } }],
    ["navn og versjon til en oppføring i listen", { name: "native-thing", version: "1.0.0", scripts: { postinstall: "x" } }]
  ])("et manifest med %s tilskrives aldri en annen pakke", (_label, manifest) => {
    withTree(installed(manifest), (dir) => {
      const r = check(dir, "--json");
      expect(r.code).toBe(1);
      expect(json(r).findings.map((f) => f.code)).toEqual([`manifest_mismatch:${AT}`, "not_inspected:native-helper@1.0.0"]);
      expect(json(r).withScripts).toEqual(["native-thing@1.0.0 (postinstall)"]);
    });
  });

  it.each([
    ["en annen mappe enn pakkenavnet", "node_modules/.pnpm/native-thing@1.0.0/node_modules/other-folder"],
    ["en mappe der versjonen bare er et prefiks (uten skilletegnet `_`)", "node_modules/.pnpm/native-thing@1.0.0-beta.1/node_modules/native-thing"]
  ])("et manifest i %s tilskrives ikke pakken", (_label, at) => {
    withTree({ files: { [`${at}/package.json`]: { name: "native-thing", version: "1.0.0", scripts: { postinstall: "x" } } } }, (dir) => {
      const r = check(dir);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`manifest_mismatch:${at}`);
    });
  });

  it("en ny versjon (via alias) som oppgir den listede versjonen gir funn", () => {
    const lockfile = lock({
      extra: ["      native-next:", "        specifier: npm:native-thing@1.0.1", "        version: native-thing@1.0.1"],
      packages: ["  native-thing@1.0.1:", `    resolution: {integrity: ${integrity("n")}}`, `    os: [${OTHER_OS}]`, ""],
      snapshots: ["  native-thing@1.0.1: {}", ""]
    });
    const at = "node_modules/.pnpm/native-thing@1.0.1/node_modules/native-thing";
    withTree({ lockfile, files: { [`${at}/package.json`]: { name: "native-thing", version: "1.0.0", scripts: { postinstall: "x" } } } }, (dir) => {
      const r = check(dir, "--json");
      expect(r.code).toBe(1);
      expect(json(r).findings.map((f) => f.code)).toEqual([`manifest_mismatch:${at}`, "not_inspected:native-thing@1.0.1"]);
    });
  });

  it("mappenavn med scope og peer-suffiks hører til pakken; en etterlatt mappe som stemmer med seg selv, gir ingen funn", () => {
    const lockfile = lock({
      deps: ["native-thing", "plain"],
      extra: ["      '@acme/native':", "        specifier: ^1.0.0", "        version: 1.0.0(plain@1.0.0)"],
      packages: ["  '@acme/native@1.0.0':", `    resolution: {integrity: ${integrity("s")}}`, "    peerDependencies:", "      plain: ^1.0.0", ""],
      snapshots: ["  '@acme/native@1.0.0(plain@1.0.0)':", "    dependencies:", "      plain: 1.0.0", ""]
    });
    const files = {
      "node_modules/.pnpm/@acme+native@1.0.0_plain@1.0.0/node_modules/@acme/native/package.json": { name: "@acme/native", version: "1.0.0", scripts: { postinstall: "x" } },
      "node_modules/.pnpm/old-thing@0.5.0/node_modules/old-thing/package.json": { name: "old-thing", version: "0.5.0", scripts: { postinstall: "x" } }
    };
    withTree({ lockfile, files, allowlist: allow(entry("native-thing"), entry("@acme/native")) }, (dir) => {
      const r = check(dir);
      expect(r.out).not.toContain("FUNN");
      expect(r.out).toContain("@acme/native@1.0.0 (postinstall)");
      expect(r.code).toBe(0);
    });
  });
});

describe("install-scripts: npm-lockfiler og kjøringsfeil", () => {
  const npmLock = (hasInstallScript) => JSON.stringify({ name: "j", lockfileVersion: 3, requires: true, packages: { "": { name: "j" }, "node_modules/job-tool": { version: "2.0.0", resolved: "https://registry.npmjs.org/job-tool/-/job-tool-2.0.0.tgz", integrity: integrity("t"), ...(hasInstallScript ? { hasInstallScript: true } : {}) } } });

  it("hasInstallScript i en npm-lockfil krever en listet navn@versjon", () => {
    withTree({ files: { "infra/job/package-lock.json": npmLock(true) } }, (dir) => {
      expect(check(dir).out).toContain("script_not_allowed:job-tool@2.0.0");
      writeFileSync(join(dir, DEFAULT_ALLOWLIST), allow(entry("native-thing"), entry("job-tool", ["postinstall"], "2.0.0")));
      expect(check(dir).code).toBe(0);
    });
    withTree({ files: { "infra/job/package-lock.json": npmLock(false) } }, (dir) => expect(check(dir).code).toBe(0));
  });

  it.each([
    ["ingen node_modules", (dir) => rmSync(join(dir, "node_modules"), { recursive: true, force: true })],
    ["ingen liste", (dir) => rmSync(join(dir, DEFAULT_ALLOWLIST))],
    ["ugyldig liste", (dir) => writeFileSync(join(dir, DEFAULT_ALLOWLIST), "{")],
    ["en lockfil som ikke kan tolkes", (dir) => writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '10.0'\n")]
  ])("%s gir exit 2, aldri grønt", (_label, damage) => {
    withTree({}, (dir) => {
      damage(dir);
      expect(check(dir).code).toBe(2);
    });
  });

  it("listen har en streng form", () => {
    expect(parseAllowlist(allow(entry("a"), entry("@s/b", ["install", "hooks-dir"])))).toHaveLength(2);
    for (const bad of [
      "[]",
      JSON.stringify({ schema: "ci-install-scripts/v2", entries: [] }),
      JSON.stringify({ schema: "ci-install-scripts/v1", entries: [], extra: 1 }),
      allow({ ...entry("a"), extra: 1 }),
      allow(entry("a", [])),
      allow(entry("a", ["prepare"])),
      allow(entry("a", ["postinstall", "postinstall"])),
      allow(entry("a"), entry("a")),
      allow({ ...entry("a"), reason: "" }),
      allow({ ...entry("a"), version: "^1.0.0" }),
      allow({ ...entry("../a") })
    ]) expect(() => parseAllowlist(bad), bad).toThrow();
  });

  it("sporede filer som er slettet uten å være staget, teller ikke; listen er fortsatt påkrevd", () => {
    const npmLock = JSON.stringify({ name: "job", lockfileVersion: 3, packages: { "": { name: "job" } } });
    withTree({ files: { "infra/job/package-lock.json": npmLock } }, (dir) => {
      spawnSync("git", ["add", "-A"], { cwd: dir });
      rmSync(join(dir, "infra/job/package-lock.json"));
      const r = check(dir);
      expect(r.code, `${r.out}${r.err}`).toBe(0);
      rmSync(join(dir, DEFAULT_ALLOWLIST));
      expect(check(dir).code).toBe(2);
    });
  });

  it("run() i prosessen gir samme exit-kontrakt", () => {
    withTree({}, (dir) => expect(run(["--cwd", dir])).toBe(0));
    expect(run(["--ukjent"])).toBe(2);
  });
});

describe("gjennom avhengighetsporten: listen kan ikke åpne for en ny pakke i samme endring", () => {
  const DEPCHECK = join(REPO, "ops/evolution/dependency-check.ts");
  const gate = (change, { base = {} } = {}) => {
    const dir = gitRepo(baseFiles(base));
    try {
      write(dir, change);
      commitAll(dir);
      const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", DEPCHECK, "--cwd", dir, "--base", "base", "--json"], { encoding: "utf8" });
      return { code: r.status, out: r.stdout, json: JSON.parse(r.stdout.slice(r.stdout.indexOf("\n{") + 1)) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const newPackage = { "package.json": pkg({ zod: "^3.25.0", evil: "^1.0.0" }), "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "evil@1.0.0": res({ integrity: INTEGRITY(2) }) }) };

  it("ny pakke pluss listeoppføring for den gir funn og exit 1", () => {
    const r = gate({ ...newPackage, [DEFAULT_ALLOWLIST]: allow(entry("evil")) });
    expect(r.code).toBe(1);
    expect(r.json.findings.map((f) => f.code)).toContain("install_allowlist_new_package:evil@1.0.0");
    expect(r.out).toContain("KREVER EIERENS OPPMERKSOMHET (installasjonsskript-listen");
  });

  it("et nytt navn i listen krever eieren, også når basen alt har pakken i en lockfil (forhåndsgodkjenning i to steg)", () => {
    const r = gate({ [DEFAULT_ALLOWLIST]: allow(entry("zod", ["postinstall"], "3.25.76")) });
    expect(r.code).toBe(1);
    expect(r.json.findings.map((f) => [f.code, f.severity])).toEqual([["install_allowlist_new_package:zod@3.25.76", "owner_review"]]);
  });

  it("en ny krok på en godkjent pakke basen alt har, krever eieren", () => {
    const base = { [DEFAULT_ALLOWLIST]: allow(entry("zod", ["postinstall"], "3.25.76")) };
    const r = gate({ [DEFAULT_ALLOWLIST]: allow(entry("zod", ["install", "postinstall"], "3.25.76")) }, { base });
    expect(r.code).toBe(1);
    expect(r.json.findings.map((f) => f.code)).toContain("install_allowlist_new_package:zod@3.25.76");
  });

  it("det samme gjelder en pakke basen bare har i en npm-lockfil", () => {
    const npmLock = JSON.stringify({ name: "job", lockfileVersion: 3, packages: { "": { name: "job" }, "node_modules/native-job": { version: "1.0.0", hasInstallScript: true } } });
    const r = gate({ [DEFAULT_ALLOWLIST]: allow(entry("native-job")) }, { base: { "infra/job/package-lock.json": npmLock, [DEFAULT_ALLOWLIST]: allow() } });
    expect(r.code, r.out).toBe(1);
    expect(r.json.findings.map((f) => f.code)).toEqual(["install_allowlist_new_package:native-job@1.0.0"]);
  });

  it("versjonsbump av en godkjent pakke (samme navn, ingen nye kroker) er ikke en ny pakke", () => {
    const base = { [DEFAULT_ALLOWLIST]: allow(entry("evil", ["preinstall", "postinstall"], "0.9.0")) };
    for (const hooks of [["preinstall", "postinstall"], ["postinstall", "preinstall"], ["postinstall"]]) {
      const r = gate({ ...newPackage, [DEFAULT_ALLOWLIST]: allow(entry("evil", hooks)) }, { base });
      expect(r.json.findings.map((f) => f.code).filter((c) => c.startsWith("install_allowlist_")), hooks.join()).toEqual(["install_allowlist_changed:config/ci/install-scripts.json"]);
    }
  });

  it.each([
    ["et annet navn", entry("evil-two", ["postinstall"]), "install_allowlist_new_package:evil-two@1.0.0"],
    ["en ny krok", entry("evil", ["postinstall", "install"]), "install_allowlist_new_package:evil@1.0.0"],
    ["en ny krok på en oppføring som alt er godkjent", entry("evil", ["preinstall"], "0.9.0"), "install_allowlist_new_package:evil@0.9.0"]
  ])("en ny oppføring med %s krever eieren", (_label, added, code) => {
    const base = { [DEFAULT_ALLOWLIST]: allow(entry("evil", ["postinstall"], "0.9.0")) };
    const r = gate({ ...newPackage, [DEFAULT_ALLOWLIST]: allow(added) }, { base });
    expect(r.code).toBe(1);
    expect(r.json.findings.map((f) => f.code)).toContain(code);
  });

  it("kun fjernede oppføringer strammer inn: E2, ikke funn; en uleselig liste krever eieren", () => {
    const base = { [DEFAULT_ALLOWLIST]: allow(entry("zod", ["postinstall"], "3.25.76")) };
    const removed = gate({ [DEFAULT_ALLOWLIST]: allow() }, { base });
    expect(removed.code).toBe(0);
    const unreadable = gate({ [DEFAULT_ALLOWLIST]: "{" }, { base });
    expect(unreadable.code).toBe(1);
    expect(unreadable.json.findings.map((f) => f.code)).toContain("install_allowlist_unreadable:config/ci/install-scripts.json");
  });
});

describe("dette repoet", () => {
  it("de installerte pakkene matcher den versjonspinnede listen, uten funn", () => {
    const r = check(REPO);
    expect(r.out.split("\n").filter((l) => l.startsWith("FUNN"))).toEqual([]);
    expect(r.code).toBe(0);
    const allowlist = parseAllowlist(readFileSync(join(REPO, DEFAULT_ALLOWLIST), "utf8"));
    expect(allowlist.length).toBeGreaterThan(5);
  });
});
