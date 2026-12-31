import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commitAll, gitRepo, write } from "../../evolution/test/supply-fixtures.mjs";
import { evaluateRisk, newPackages } from "../risk.ts";
import { buildSbom, diffSbom, loadSbomInputs, renderSbom } from "../sbom.ts";

/** WP-EV7: SBOM (CycloneDX 1.5) generert deterministisk fra lockfilen, npm-lockfiler og byggfiler. Syntetiske data, ingen nettverk. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = join(REPO, "ops/supply/sbom.ts");

const integrity = (seed) => `sha512-${createHash("sha512").update(seed).digest("base64")}`;
const hex = (seed) => createHash("sha512").update(seed).digest("hex");
const digest = (c) => c.repeat(64);

const pkgEntry = (key) => [`  ${/^@|:/.test(key) ? `'${key}'` : key}:`, `    resolution: {integrity: ${integrity(key)}}`, ""];

function lockfile({ extraPackages = [], extraSnapshots = [] } = {}) {
  const packages = ["devtool@1.0.0", "inner@1.0.0", "left@2.0.0", "native@1.0.0", "peer@1.0.0", "real@1.0.0", "shared@1.0.0", "@scope/pure@3.1.0"];
  return [
    "lockfileVersion: '9.0'", "",
    "settings:", "  autoInstallPeers: true", "  excludeLinksFromLockfile: false", "",
    "importers:", "",
    "  .:", "    devDependencies:", "      devtool:", "        specifier: ^1.0.0", "        version: 1.0.0", "",
    "  apps/api:", "    dependencies:",
    "      '@acme/lib':", "        specifier: workspace:*", "        version: link:../../packages/lib",
    "      left:", "        specifier: ^2.0.0", "        version: 2.0.0(peer@1.0.0)",
    "      aliased:", "        specifier: npm:real@^1.0.0", "        version: real@1.0.0",
    "      '@scope/pure':", "        specifier: 3.1.0", "        version: 3.1.0",
    "    optionalDependencies:", "      native:", "        specifier: 1.0.0", "        version: 1.0.0", "",
    "  packages/lib:", "    dependencies:", "      inner:", "        specifier: 1.0.0", "        version: 1.0.0", "",
    "packages:", "",
    ...packages.flatMap(pkgEntry), ...extraPackages,
    "snapshots:", "",
    "  '@scope/pure@3.1.0': {}", "",
    "  devtool@1.0.0:", "    dependencies:", "      shared: 1.0.0", "",
    "  inner@1.0.0: {}", "",
    "  left@2.0.0(peer@1.0.0):", "    dependencies:", "      peer: 1.0.0", "      shared: 1.0.0", "",
    "  native@1.0.0:", "    optional: true", "",
    "  peer@1.0.0: {}", "",
    "  real@1.0.0: {}", "",
    "  shared@1.0.0: {}", "",
    ...extraSnapshots
  ].join("\n");
}

const npmLock = (packages) => JSON.stringify({ name: "job", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "job", version: "1.0.0" }, ...packages } });
const npmEntry = (name, version, seed = `${name}@${version}`) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`, integrity: integrity(seed) });

const DOCKERFILE = [
  `FROM node:22-alpine@sha256:${digest("a")} AS build`,
  "RUN pnpm install --frozen-lockfile",
  "FROM build",
  "COPY --from=build /x /y",
  `COPY --from=busybox:1.36@sha256:${digest("b")} /bin/busybox /bin/busybox`,
  ""
].join("\n");
const COMPOSE = [
  "services:",
  "  db:",
  `    image: pgvector/pgvector:pg16@sha256:${digest("c")}`,
  "  app:",
  "    build:",
  "      context: ..",
  "    image: jarvis-app:local",
  ""
].join("\n");

const inputs = (over = {}) => ({
  rootManifest: { name: "jarvis", version: "0.1.0" },
  lockfile: lockfile(),
  manifests: {
    "apps/api/package.json": { name: "@acme/api", version: "0.1.0" },
    "packages/lib/package.json": { name: "@acme/lib", version: "0.2.0" }
  },
  npmLockfiles: { "infra/job/package-lock.json": npmLock({ "node_modules/tool": { ...npmEntry("tool", "2.0.0"), hasInstallScript: true } }) },
  dockerfiles: { "infra/local/app.Dockerfile": DOCKERFILE },
  composeFiles: { "infra/local/docker-compose.yml": COMPOSE },
  unverifiedDownloads: { schema: "ci-unverified-downloads/v1", entries: [{ file: "infra/local/app.Dockerfile", kind: "download", url: "https://example.invalid/models/m.bin", pinned_by: "none", status: "UNVERIFIED", reason: "syntetisk" }] },
  ...over
});

const byRef = (bom) => Object.fromEntries(bom.components.map((c) => [c["bom-ref"], c]));
const prop = (component, name) => component.properties?.filter((p) => p.name === name).map((p) => p.value) ?? [];
const codes = (findings) => findings.map((f) => f.code).sort();

describe("CycloneDX-form og determinisme", () => {
  const { bom, findings } = buildSbom(inputs());

  it("er CycloneDX 1.5 uten tidsstempel, med serienummer avledet av innholdet og ingen audit-funn", () => {
    expect(bom.bomFormat).toBe("CycloneDX");
    expect(bom.specVersion).toBe("1.5");
    expect(bom.version).toBe(1);
    expect(bom.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(renderSbom(bom)).not.toMatch(/timestamp|\d{4}-\d\d-\d\dT/);
    expect(bom.metadata.component).toMatchObject({ type: "application", name: "jarvis", version: "0.1.0", "bom-ref": "jarvis" });
    expect(findings).toEqual([]);
  });

  it("samme innhold i en annen nøkkelrekkefølge gir byte-lik utdata; endret innhold gir annet serienummer", () => {
    const i = inputs();
    const flipped = { ...i, manifests: Object.fromEntries(Object.entries(i.manifests).reverse()) };
    expect(renderSbom(buildSbom(flipped).bom)).toBe(renderSbom(bom));
    const other = buildSbom(inputs({ rootManifest: { name: "jarvis", version: "0.1.1" } })).bom;
    expect(other.serialNumber).not.toBe(bom.serialNumber);
  });

  it("registerpakker har purl, sha512 i hex og kilde; scoped navn får %40", () => {
    const c = byRef(bom);
    expect(c["pkg:npm/left@2.0.0"]).toMatchObject({ type: "library", name: "left", version: "2.0.0", purl: "pkg:npm/left@2.0.0", hashes: [{ alg: "SHA-512", content: hex("left@2.0.0") }] });
    expect(c["pkg:npm/%40scope/pure@3.1.0"]).toMatchObject({ group: "@scope", name: "pure", version: "3.1.0" });
    expect(prop(c["pkg:npm/left@2.0.0"], "jarvis:source")).toEqual(["pnpm-lock.yaml"]);
    expect(prop(c["pkg:npm/tool@2.0.0"], "jarvis:source")).toEqual(["infra/job/package-lock.json"]);
    expect(prop(c["pkg:npm/tool@2.0.0"], "jarvis:install-script")).toEqual(["true"]);
  });

  it("scope: required/optional fra produksjonslukningen (workspace-lenker følges), excluded for kun-utvikling", () => {
    const scope = Object.fromEntries(bom.components.map((c) => [c["bom-ref"], c.scope]));
    for (const ref of ["pkg:npm/left@2.0.0", "pkg:npm/peer@1.0.0", "pkg:npm/shared@1.0.0", "pkg:npm/real@1.0.0", "pkg:npm/inner@1.0.0", "pkg:npm/%40scope/pure@3.1.0"]) expect(scope[ref], ref).toBe("required");
    expect(scope["pkg:npm/native@1.0.0"]).toBe("optional");
    expect(scope["pkg:npm/devtool@1.0.0"]).toBe("excluded");
  });

  it("en avhengighet som bare nås gjennom et snapshots valgfrie kant er «optional», ikke «required»", () => {
    const text = lockfile({ extraPackages: pkgEntry("opt@1.0.0"), extraSnapshots: ["  opt@1.0.0:", "    optional: true", ""] })
      .replace("  inner@1.0.0: {}", "  inner@1.0.0:\n    optionalDependencies:\n      opt: 1.0.0");
    expect(byRef(buildSbom(inputs({ lockfile: text })).bom)["pkg:npm/opt@1.0.0"].scope).toBe("optional");
  });

  it("arbeidsområdepakker er komponenter og kantene følger alias og workspace-lenker", () => {
    const c = byRef(bom);
    expect(c["pkg:npm/%40acme/lib@0.2.0"]).toMatchObject({ type: "library", group: "@acme", name: "lib" });
    expect(prop(c["pkg:npm/%40acme/lib@0.2.0"], "jarvis:workspace")).toEqual(["packages/lib"]);
    const deps = Object.fromEntries(bom.dependencies.map((d) => [d.ref, d.dependsOn]));
    expect(deps["pkg:npm/%40acme/api@0.1.0"]).toEqual(["pkg:npm/%40acme/lib@0.2.0", "pkg:npm/%40scope/pure@3.1.0", "pkg:npm/left@2.0.0", "pkg:npm/native@1.0.0", "pkg:npm/real@1.0.0"]);
    expect(deps["pkg:npm/%40acme/lib@0.2.0"]).toEqual(["pkg:npm/inner@1.0.0"]);
    expect(deps["pkg:npm/left@2.0.0"]).toEqual(["pkg:npm/peer@1.0.0", "pkg:npm/shared@1.0.0"]);
    expect(deps["jarvis"]).toContain("pkg:npm/%40acme/api@0.1.0");
    // hver kant peker på en komponent som finnes
    const refs = new Set([...bom.components.map((x) => x["bom-ref"]), "jarvis"]);
    for (const d of bom.dependencies) for (const r of [d.ref, ...d.dependsOn]) expect(refs.has(r), r).toBe(true);
  });

  it("containerbilder er pinnede referanser (stadier og byggebilder hoppes over); uverifiserte nedlastinger merkes", () => {
    const containers = bom.components.filter((x) => x.type === "container").map((x) => x.purl).sort();
    expect(containers).toEqual([
      `pkg:oci/busybox@sha256%3A${digest("b")}?repository_url=docker.io/library/busybox&tag=1.36`,
      `pkg:oci/node@sha256%3A${digest("a")}?repository_url=docker.io/library/node&tag=22-alpine`,
      `pkg:oci/pgvector@sha256%3A${digest("c")}?repository_url=docker.io/pgvector/pgvector&tag=pg16`
    ]);
    const file = bom.components.find((x) => x.type === "file");
    expect(file).toMatchObject({ name: "m.bin", externalReferences: [{ type: "distribution", url: "https://example.invalid/models/m.bin" }] });
    expect(prop(file, "jarvis:verification")).toEqual(["unverified"]);
    expect(JSON.stringify(bom)).not.toContain("jarvis-app:local");
  });
});

describe("revisjonen av lås- og byggfiler feiler lukket", () => {
  const tarball = ["  evil@1.0.0:", `    resolution: {integrity: ${integrity("x")}, tarball: https://example.invalid/e.tgz}`, "    version: 1.0.0", ""];
  const noIntegrity = ["  bare@1.0.0:", "    resolution: {}", ""];

  it("en pakke utenfor registeret eller uten integritet gir funn", () => {
    const { findings } = buildSbom(inputs({ lockfile: lockfile({ extraPackages: [...tarball, ...noIntegrity], extraSnapshots: ["  bare@1.0.0: {}", "", "  evil@1.0.0: {}", ""] }) }));
    expect(codes(findings)).toEqual(["lock_entry_not_registry:bare@1.0.0", "lock_entry_not_registry:evil@1.0.0"]);
  });

  it("npm-lockfil: annen vert, manglende integritet eller ulik integritet for samme navn@versjon gir funn", () => {
    const bad = npmLock({
      "node_modules/elsewhere": { version: "1.0.0", resolved: "https://mirror.example.invalid/elsewhere-1.0.0.tgz", integrity: integrity("e") },
      "node_modules/nohash": { version: "1.0.0", resolved: "https://registry.npmjs.org/nohash/-/nohash-1.0.0.tgz" },
      "node_modules/shared": npmEntry("shared", "1.0.0", "annet innhold")
    });
    const { findings } = buildSbom(inputs({ npmLockfiles: { "infra/job/package-lock.json": bad } }));
    expect(codes(findings)).toEqual(["integrity_conflict:shared@1.0.0", "npm_entry_not_registry:infra/job/package-lock.json:elsewhere@1.0.0", "npm_entry_not_registry:infra/job/package-lock.json:nohash@1.0.0"]);
  });

  it("en npm-oppføring med en versjon som ikke er semver er ikke en registerpakke", () => {
    const odd = npmLock({ "node_modules/odd": { version: "1.0", resolved: "https://registry.npmjs.org/odd/-/odd-1.0.tgz", integrity: integrity("odd") } });
    expect(codes(buildSbom(inputs({ npmLockfiles: { "infra/job/package-lock.json": odd } })).findings)).toEqual(["npm_entry_not_registry:infra/job/package-lock.json:odd@1.0"]);
  });

  it("en ekstra, fremmed hash ved siden av den riktige er en integritetskonflikt", () => {
    const extra = { ...npmEntry("shared", "1.0.0"), integrity: `${integrity("shared@1.0.0")} ${integrity("annet")}` };
    const { findings } = buildSbom(inputs({ npmLockfiles: { "infra/job/package-lock.json": npmLock({ "node_modules/shared": extra }) } }));
    expect(codes(findings)).toEqual(["integrity_conflict:shared@1.0.0"]);
    const alone = buildSbom(inputs({ npmLockfiles: { "infra/job/package-lock.json": npmLock({ "node_modules/tool": { ...npmEntry("tool", "2.0.0"), integrity: `${integrity("tool@2.0.0")} ${integrity("annet")}` } }) } }));
    expect(codes(alone.findings)).toEqual(["integrity_conflict:tool@2.0.0"]);
  });

  it("npm-lockfil: «inBundle» fritar kun en oppføring uten egen kilde og hash, under en pakke som faktisk bundler", () => {
    const lock = npmLock({
      "node_modules/bundler": { ...npmEntry("bundler", "1.0.0"), bundleDependencies: ["inner"] },
      "node_modules/bundler/node_modules/inner": { version: "1.0.0", inBundle: true },
      "node_modules/bundler/node_modules/deeper": { version: "1.0.0", inBundle: true },
      "node_modules/sourced": { version: "1.0.0", inBundle: true, resolved: "https://elsewhere.invalid/sourced.tgz", integrity: integrity("s") },
      "node_modules/hashonly": { version: "1.0.0", inBundle: true, integrity: integrity("h") },
      "node_modules/loose": { version: "1.0.0", inBundle: true },
      "node_modules/plain-parent": npmEntry("plain-parent", "1.0.0"),
      "node_modules/plain-parent/node_modules/child": { version: "1.0.0", inBundle: true },
      // under en bundlende forelder, men med egen kilde eller egen hash: kontrolleres likevel
      "node_modules/bundler/node_modules/own-source": { version: "1.0.0", inBundle: true, resolved: "https://elsewhere.invalid/own-source.tgz" },
      "node_modules/bundler/node_modules/own-hash": { version: "1.0.0", inBundle: true, integrity: integrity("o") },
      // forelderen finnes ikke i lockfilen: ingen bundler
      "node_modules/ghost/node_modules/orphan": { version: "1.0.0", inBundle: true }
    });
    const { findings } = buildSbom(inputs({ npmLockfiles: { "infra/job/package-lock.json": lock } }));
    expect(codes(findings)).toEqual(["child", "deeper", "hashonly", "loose", "orphan", "own-hash", "own-source", "sourced"].map((n) => `npm_entry_not_registry:infra/job/package-lock.json:${n}@1.0.0`));
  });

  const notRegistry = (lock, ...ids) => expect(codes(buildSbom(inputs({ npmLockfiles: { "infra/job/package-lock.json": lock } })).findings)).toEqual(ids.map((id) => `npm_entry_not_registry:infra/job/package-lock.json:${id}`));

  it("npm-lockfil: «resolved» må være registerets egen adresse for akkurat dette navnet og denne versjonen (alias via «name»)", () => {
    const lock = npmLock({
      // godkjent navn og versjon, men adresse og hash fra en annen pakke
      "node_modules/@acme/tool": npmEntry("evil", "1.0.0"),
      // samme navn, adressen til en annen versjon
      "node_modules/older": { ...npmEntry("older", "1.0.0"), version: "2.0.0" },
      // et navn som ville blitt normalisert til en annen pakke i URL-en
      "node_modules/walk": { name: "walk/../evil", version: "1.0.0", resolved: "https://registry.npmjs.org/walk/../evil/-/evil-1.0.0.tgz", integrity: integrity("walk") },
      // ikke et gyldig pakkenavn, selv når adressen er bygd nøyaktig av navnet
      "node_modules/dots": { name: "..", version: "1.0.0", resolved: "https://registry.npmjs.org/../-/..-1.0.0.tgz", integrity: integrity("dots") },
      "node_modules/query": { ...npmEntry("query", "1.0.0"), resolved: `${npmEntry("query", "1.0.0").resolved}?x=1` },
      "node_modules/meta": npmEntry("meta", "1.0.0+b"),
      // alias: adressen gjelder «name», ikke nøkkelen
      "node_modules/key-name": { name: "keyed", ...npmEntry("key-name", "1.0.0") },
      "node_modules/ok-alias": { name: "real", ...npmEntry("real", "1.0.0") },
      "node_modules/@scope/ok": npmEntry("@scope/ok", "1.0.0")
    });
    notRegistry(lock, "..@1.0.0", "@acme/tool@1.0.0", "keyed@1.0.0", "meta@1.0.0+b", "older@2.0.0", "query@1.0.0", "walk/../evil@1.0.0");
  });

  it("npm-lockfil: en forelder som bundler et annet navn fritar ikke en vanlig avhengighet uten kilde og hash", () => {
    const lock = npmLock({
      "node_modules/parent": { ...npmEntry("parent", "1.0.0"), dependencies: { innocent: "1.0.0" }, bundleDependencies: ["other-thing"] },
      "node_modules/parent/node_modules/innocent": { name: "evil", version: "1.0.0", inBundle: true }
    });
    notRegistry(lock, "evil@1.0.0");
  });

  it("npm-lockfil: «bundleDependencies: true» bundler bare «dependencies», aldri valgfrie eller peer (slik npm 10 leser det)", () => {
    const lock = npmLock({
      "node_modules/parent": { ...npmEntry("parent", "1.0.0"), dependencies: { kept: "1.0.0" }, optionalDependencies: { opt: "1.0.0" }, peerDependencies: { peered: "1.0.0" }, bundleDependencies: true },
      "node_modules/parent/node_modules/kept": { version: "1.0.0", inBundle: true },
      "node_modules/parent/node_modules/opt": { name: "evil-opt", version: "1.0.0", inBundle: true },
      "node_modules/parent/node_modules/peered": { name: "evil-peer", version: "1.0.0", inBundle: true }
    });
    notRegistry(lock, "evil-opt@1.0.0", "evil-peer@1.0.0");
  });

  it("npm-lockfil: den bundlede lukningen fritas (listede navn, det som ligger under dem, og avhengighetene løftet i bundlerens mappe), men ikke noe utenfor den", () => {
    const bundled = (extra = {}) => ({ version: "1.0.0", inBundle: true, ...extra });
    const lock = npmLock({
      "node_modules/parent": { ...npmEntry("parent", "1.0.0"), bundledDependencies: ["carrier"] },
      "node_modules/parent/node_modules/carrier": bundled({ dependencies: { hoisted: "1.0.0", "@s/h": "1.0.0" }, optionalDependencies: { opt: "1.0.0" }, peerDependencies: { peered: "1.0.0" }, devDependencies: { dev: "1.0.0" } }),
      "node_modules/parent/node_modules/carrier/node_modules/nested": bundled(),
      "node_modules/parent/node_modules/hoisted": bundled({ dependencies: { deeper: "1.0.0" } }),
      "node_modules/parent/node_modules/hoisted/node_modules/deeper": bundled(),
      "node_modules/parent/node_modules/@s/h": bundled(),
      "node_modules/parent/node_modules/opt": bundled(),
      "node_modules/parent/node_modules/peered": bundled(),
      "node_modules/parent/node_modules/dev": bundled(),
      "node_modules/parent/node_modules/stray": bundled(),
      // listen som objekt teller også
      "node_modules/objparent": { ...npmEntry("objparent", "1.0.0"), bundleDependencies: { held: "1.0.0" } },
      "node_modules/objparent/node_modules/held": bundled(),
      // en bundler uten egen kilde har ingen tarball
      "node_modules/unsourced": { version: "1.0.0", bundleDependencies: ["x"] },
      "node_modules/unsourced/node_modules/x": bundled()
    });
    notRegistry(lock, "dev@1.0.0", "stray@1.0.0", "unsourced@1.0.0", "x@1.0.0");
  });

  it("npm-lockfil: et listet navn dekker bare seg selv og det som ligger under det, ikke et navn som bare begynner likt", () => {
    notRegistry(npmLock({
      "node_modules/linked": { ...npmEntry("linked", "1.0.0"), bundleDependencies: ["e"] },
      "node_modules/linked/node_modules/evil": { version: "1.0.0", inBundle: true, hasInstallScript: true }
    }), "evil@1.0.0");
  });

  it("npm-lockfil: har en oppføring begge skrivemåtene av bundle-listen, gjelder «bundleDependencies»", () => {
    notRegistry(npmLock({
      "node_modules/linked": { ...npmEntry("linked", "1.0.0"), bundleDependencies: ["x"], bundledDependencies: ["evil"] },
      "node_modules/linked/node_modules/evil": { version: "1.0.0", inBundle: true, hasInstallScript: true }
    }), "evil@1.0.0");
  });

  it("npm-lockfil: en «inBundle»-merket løftet oppføring med egen «resolved» kontrolleres av både SBOM- og risikoporten", async () => {
    const tree = (carrier, extra = {}) => npmLock({
      "node_modules/known": npmEntry("known", "1.0.0"),
      "node_modules/outer": { ...npmEntry("outer", "1.0.0"), bundleDependencies: ["carrier"] },
      "node_modules/outer/node_modules/carrier": { version: "1.0.0", inBundle: true, ...carrier },
      ...extra
    });
    const head = tree({ dependencies: { known: "1.0.0" } }, {
      "node_modules/outer/node_modules/known": { version: "1.0.0", inBundle: true, hasInstallScript: true, resolved: npmEntry("evil", "1.0.0").resolved }
    });
    notRegistry(head, "known@1.0.0");
    const npmOnly = (lock) => ({ lockfile: null, npmLockfiles: { "infra/job/package-lock.json": lock } });
    const changes = newPackages(npmOnly(tree({})), npmOnly(head));
    const offline = async () => ({ status: "unavailable", reason: "test" });
    const report = await evaluateRisk({ ...changes, source: { packument: offline, advisories: offline }, now: new Date("2026-12-31T00:00:00Z") });
    expect(codes(report.findings)).toEqual(["integrity_changed:known@1.0.0"]);
  });

  it("upinnet eller uavklarbart bilde gir funn (også i COPY --from)", () => {
    const dockerfile = ["FROM node:22-alpine", "FROM ${BASE}", "COPY --from=nginx:1 /a /b", ""].join("\n");
    const compose = ["services:", "  db:", "    image: postgres:16", ""].join("\n");
    const { findings } = buildSbom(inputs({ dockerfiles: { "x/Dockerfile": dockerfile }, composeFiles: { "x/docker-compose.yml": compose } }));
    expect(codes(findings)).toEqual(["image_unpinned:x/Dockerfile:1", "image_unpinned:x/Dockerfile:3", "image_unpinned:x/docker-compose.yml:3", "image_unresolvable:x/Dockerfile:2"]);
  });

  it("gjenbruk av et eget byggnavn og en pinnet ARG-standard er ingen funn; en form som ikke kan tolkes er et funn", () => {
    const compose = ["x-app: &app", "  build: .", "  image: app:local", "services:", "  api:", "    <<: *app", "  worker:", "    image: app:local", ""].join("\n");
    const dockerfile = [`ARG BASE=node:22-alpine@sha256:${digest("a")}`, "FROM ${BASE}", ""].join("\n");
    expect(buildSbom(inputs({ dockerfiles: { "x/Dockerfile": dockerfile }, composeFiles: { "x/docker-compose.yml": compose } })).findings).toEqual([]);
    const odd = buildSbom(inputs({
      dockerfiles: { "x/Dockerfile": `# escape=\`\nFROM node:22@sha256:${digest("a")}\n` },
      composeFiles: { "x/docker-compose.yml": "services:\n  a: {image: evil/image:latest}\n" }
    })).findings;
    expect(codes(odd)).toEqual(["build_file_unparsed:x/Dockerfile:1", "build_file_unparsed:x/docker-compose.yml:2"]);
  });

  it("legitimasjon i en URL fra lockfilen eller nedlastingslisten vises aldri, verken i funn eller i SBOM-en", () => {
    const secret = ["passord", "-", "1234567"].join("");
    const url = `https://bruker:${secret}@pkg.example.invalid/x.tgz`;
    const { bom, findings } = buildSbom(inputs({
      lockfile: lockfile({ extraPackages: [`  'remote@${url}':`, `    resolution: {tarball: ${url}}`, ""], extraSnapshots: [`  'remote@${url}': {}`, ""] }),
      unverifiedDownloads: { entries: [{ url: `https://bruker:${secret}@dl.example.invalid`, kind: "download", file: "x/Dockerfile" }] }
    }));
    expect(codes(findings).some((c) => c.startsWith("lock_entry_not_registry:remote@https://***@"))).toBe(true);
    const all = JSON.stringify(findings) + renderSbom(bom);
    expect(all).not.toContain(secret);
    expect(all).toContain("https://***@dl.example.invalid");
  });

  it("en importør uten package.json gir funn", () => {
    const { findings } = buildSbom(inputs({ manifests: { "apps/api/package.json": { name: "@acme/api", version: "0.1.0" } } }));
    expect(codes(findings)).toEqual(["importer_without_manifest:packages/lib"]);
  });

  it("en npm-lockfil med ugyldig form kaster (aldri en tom liste)", () => {
    expect(() => buildSbom(inputs({ npmLockfiles: { "a/package-lock.json": "{" } }))).toThrow(/package-lock/);
    expect(() => buildSbom(inputs({ npmLockfiles: { "a/package-lock.json": JSON.stringify({ lockfileVersion: 1, dependencies: {} }) } }))).toThrow(/lockfileVersion/);
  });
});

describe("verifisering mot treet", () => {
  const files = () => ({
    "package.json": { name: "jarvis", version: "0.1.0" },
    "pnpm-workspace.yaml": "packages:\n  - \"apps/*\"\n  - \"packages/*\"\n",
    "apps/api/package.json": { name: "@acme/api", version: "0.1.0" },
    "packages/lib/package.json": { name: "@acme/lib", version: "0.2.0" },
    "pnpm-lock.yaml": lockfile(),
    "infra/local/app.Dockerfile": DOCKERFILE,
    "infra/local/docker-compose.yml": COMPOSE,
    ".gitignore": "dist/\n"
  });
  const sbomRun = (cwd, ...args) => spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, ...args, "--cwd", cwd], { encoding: "utf8" });

  it("generate skriver filen, verify er grønn, og tukling eller foreldelse gir exit 1", () => {
    const dir = gitRepo(files());
    try {
      const out = join(dir, "dist/supply/sbom.cdx.json");
      expect(sbomRun(dir, "generate").status).toBe(0);
      expect(sbomRun(dir, "verify", "--sbom", out).status).toBe(0);
      const original = readFileSync(out, "utf8");
      writeFileSync(out, original.replace(hex("left@2.0.0"), hex("noe helt annet")));
      const tampered = sbomRun(dir, "verify", "--sbom", out);
      expect(tampered.status).toBe(1);
      expect(tampered.stdout).toContain("pkg:npm/left@2.0.0");
      const removed = JSON.parse(original);
      removed.components = removed.components.filter((c) => c["bom-ref"] !== "pkg:npm/shared@1.0.0");
      writeFileSync(out, `${JSON.stringify(removed, null, 2)}\n`);
      expect(sbomRun(dir, "verify", "--sbom", out).status).toBe(1);
      writeFileSync(out, original);
      write(dir, { "pnpm-lock.yaml": lockfile({ extraPackages: ["  extra@1.0.0:", `    resolution: {integrity: ${integrity("extra@1.0.0")}}`, ""], extraSnapshots: ["  extra@1.0.0: {}", ""] }) });
      commitAll(dir);
      const stale = sbomRun(dir, "verify", "--sbom", out);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain("pkg:npm/extra@1.0.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("sporede filer som er slettet uten å være staget, teller ikke (lockfil og manifest er fortsatt påkrevd; en symlenke uten mål er ikke slettet)", () => {
    const npmLock = JSON.stringify({ name: "job", lockfileVersion: 3, packages: { "": { name: "job" } } });
    const dir = gitRepo({ ...files(), "infra/job/package-lock.json": npmLock, "config/ci/unverified-downloads.json": JSON.stringify({ schema: "ci-unverified-downloads/v1", entries: [] }) });
    try {
      expect(sbomRun(dir, "check").status).toBe(0);
      for (const path of ["infra/local/app.Dockerfile", "infra/local/docker-compose.yml", "infra/job/package-lock.json", "config/ci/unverified-downloads.json"]) rmSync(join(dir, path));
      const gone = sbomRun(dir, "check");
      expect(gone.status, `${gone.stdout}${gone.stderr}`).toBe(0);
      symlinkSync("finnes-ikke", join(dir, "infra/local/app.Dockerfile"));
      expect(sbomRun(dir, "check").status).toBe(2);
      rmSync(join(dir, "infra/local/app.Dockerfile"));
      // en lesefeil som ikke er «finnes ikke» (her en symlenke-løkke i stien) regnes aldri som slettet
      rmSync(join(dir, "infra/local"), { recursive: true });
      symlinkSync("local", join(dir, "infra/local"));
      expect(sbomRun(dir, "check").status).toBe(2);
      rmSync(join(dir, "infra/local"));
      rmSync(join(dir, "pnpm-lock.yaml"));
      expect(sbomRun(dir, "check").status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("legitimasjon i en npm-lockfil-nøkkel vises aldri i en feilmelding fra kommandoen", () => {
    const secret = ["passord", "-", "1357913"].join("");
    const dir = gitRepo({ ...files(), "infra/job/package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { [`https://bruker:${secret}@pkg.example.invalid/x`]: "x" } }) });
    try {
      const r = sbomRun(dir, "check");
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("https://***@pkg.example.invalid");
      expect(r.stdout + r.stderr).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("check er 0 for et rent tre, 1 ved funn og 2 når det ikke kan kjøre", () => {
    // byggfiler og lockfiler i test- og fixturmapper er testdata, ikke noe repoet bygger
    const dir = gitRepo({ ...files(), "infra/local/test/bad.Dockerfile": "FROM alpine:3\n", "apps/api/fixtures/package-lock.json": "ikke en lockfil" });
    try {
      const clean = sbomRun(dir, "check");
      expect(clean.status, `${clean.stdout}${clean.stderr}`).toBe(0);
      write(dir, { "infra/local/bad.Dockerfile": "FROM alpine:3\n" });
      const bad = sbomRun(dir, "check");
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain("image_unpinned:infra/local/bad.Dockerfile:1");
      expect(sbomRun(dir, "verify", "--sbom", join(dir, "finnes-ikke.json")).status).toBe(2);
      expect(sbomRun(dir, "check", "--ukjent").status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const empty = mkdtempSync(join(tmpdir(), "sbom-tom-"));
    try {
      expect(sbomRun(empty, "check").status).toBe(2);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  }, 60_000);

  it("diffSbom navngir lagt til, fjernet og endrede komponenter", () => {
    const a = buildSbom(inputs()).bom;
    const b = JSON.parse(JSON.stringify(a));
    b.components = b.components.filter((c) => c["bom-ref"] !== "pkg:npm/real@1.0.0");
    b.components.push({ type: "library", "bom-ref": "pkg:npm/new@1.0.0", name: "new", version: "1.0.0", purl: "pkg:npm/new@1.0.0" });
    b.components.find((c) => c["bom-ref"] === "pkg:npm/inner@1.0.0").scope = "excluded";
    expect(diffSbom(a, b)).toEqual({ added: ["pkg:npm/new@1.0.0"], removed: ["pkg:npm/real@1.0.0"], changed: ["pkg:npm/inner@1.0.0"] });
  });
});

describe("dette repoet", () => {
  it("SBOM-revisjonen av det faktiske treet har ingen funn og dekker hver pakke i lockfilen", () => {
    const loaded = loadSbomInputs(REPO);
    const { bom, findings } = buildSbom(loaded);
    expect(findings).toEqual([]);
    const locked = [...loaded.lockfile.matchAll(/^ {2}'?((?:@[^@'/]+\/)?[^@'\s]+)@[^:']+'?:\n {4}resolution:/gm)].length;
    expect(locked).toBeGreaterThan(200);
    expect(bom.components.filter((c) => c.properties?.some((p) => p.name === "jarvis:source" && p.value === "pnpm-lock.yaml"))).toHaveLength(locked);
    // hver kilde har sitt eget bidrag: jobb-imagets npm-lockfil, compose-bildene, byggfilenes bilder og de uverifiserte nedlastingene
    const sources = new Set(bom.components.flatMap((c) => (c.properties ?? []).filter((p) => p.name === "jarvis:source").map((p) => `${c.type}:${p.value}`)));
    expect([...sources]).toEqual(expect.arrayContaining(["library:infra/job-runner/claude-code/package-lock.json", "container:infra/local/docker-compose.yml", "container:infra/local/api.Dockerfile", "file:infra/local/voice-gateway.Dockerfile"]));
    expect(bom.components.filter((c) => c.type === "file")).toHaveLength(JSON.parse(readFileSync(join(REPO, "config/ci/unverified-downloads.json"), "utf8")).entries.length);
    // to generasjoner av samme tre er byte-like
    expect(renderSbom(buildSbom(loadSbomInputs(REPO)).bom)).toBe(renderSbom(bom));
  });

  it("`generate --out -` skriver hele dokumentet til stdout (aldri avkortet av exit)", () => {
    const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, "generate", "--out", "-", "--cwd", REPO], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(100_000);
    expect(JSON.parse(r.stdout).bomFormat).toBe("CycloneDX");
  }, 60_000);
});
