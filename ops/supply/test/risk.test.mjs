import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INTEGRITY, baseFiles, commitAll, gitRepo, lockText, pkg, res, write } from "../../evolution/test/supply-fixtures.mjs";
import { httpRegistrySource, REGISTRY } from "../registry-fetch.ts";
import { evaluateRisk, newPackages, snapshotSource } from "../risk.ts";

/** WP-EV7: risikoporten for nye pakker/versjoner. Registerdata er UBETRODD og kommer her alltid fra en falsk kilde eller en falsk `fetch`: ingen nettverkskall. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = join(REPO, "ops/supply/risk.ts");
const NOW = new Date("2026-12-31T00:00:00Z");
const ago = (days, from = NOW) => new Date(from.getTime() - days * 86_400_000).toISOString();

const dist = (name, version, integrity, extra = {}) => ({ integrity, tarball: `${REGISTRY}/${name}/-/${name.split("/").pop()}-${version}.tgz`, ...extra });
const provenance = { attestations: { url: `${REGISTRY}/-/npm/v1/attestations/x`, provenance: { predicateType: "https://slsa.dev/provenance/v1" } } };

/** Et pakkedokument: `versions` = { versjon: {days, ...manifestfelt} }. */
function packument(name, versions, { created = 400, from = NOW } = {}) {
  const out = { name, time: { created: ago(created, from) }, versions: {} };
  for (const [version, { days, publisher = "maintainer-a", integrity = INTEGRITY(2), distExtra, ...manifest }] of Object.entries(versions)) {
    if (days !== undefined) out.time[version] = ago(days, from);
    out.versions[version] = { name, version, _npmUser: { name: publisher, email: "private@example.invalid" }, dist: dist(name, version, integrity, distExtra), ...manifest };
  }
  return out;
}

const fake = (packages, advisories = {}) => ({
  packument: async (name) => (name in packages ? (packages[name] === null ? { status: "not_found" } : { status: "ok", doc: packages[name] }) : { status: "unavailable", reason: "test" }),
  advisories: async () => (advisories === null ? { status: "unavailable", reason: "test" } : { status: "ok", data: advisories })
});

const added = (name = "good", version = "2.0.0", integrity = INTEGRITY(2)) => [{ name, version, integrity, registry: true, sources: ["pnpm-lock.yaml"] }];
const clean = () => packument("good", { "1.0.0": { days: 300, integrity: INTEGRITY(1) }, "2.0.0": { days: 100 } });
const risk = async (packages, { list = added(), known = new Set(["good"]), advisories = {}, integrityChanged = [] } = {}) =>
  evaluateRisk({ added: list, integrityChanged, knownNames: known, source: fake(packages, advisories), now: NOW });
const codes = (report) => report.findings.map((f) => f.code);

describe("risikoregler", () => {
  it("en gammel, uendret utgiver, uten skript, råd eller avvik gir ingen funn", async () => {
    const r = await risk({ good: clean() });
    expect(r.findings).toEqual([]);
    expect(r.checked).toEqual(["good@2.0.0"]);
  });

  it.each([
    ["registeret kan ikke nås (fail closed)", {}, {}, "registry_data_unavailable:good@2.0.0", "owner_review"],
    ["pakken finnes ikke", { good: null }, {}, "registry_not_found:good@2.0.0", "rejected"],
    ["versjonen finnes ikke", { good: packument("good", { "1.0.0": { days: 300 } }) }, {}, "registry_not_found:good@2.0.0", "rejected"],
    ["lockfilen har en annen integritet enn registeret", { good: packument("good", { "2.0.0": { days: 100, integrity: INTEGRITY(3) } }) }, {}, "integrity_mismatch:good@2.0.0", "rejected"],
    ["registeret har ingen integritet", { good: packument("good", { "2.0.0": { days: 100, integrity: null } }) }, {}, "registry_integrity_missing:good@2.0.0", "owner_review"],
    ["ingen felles integritetsalgoritme (kan ikke sammenlignes)", { good: clean() }, { list: added("good", "2.0.0", "sha1-kbNvbzA0MTNXd3WHkIcMM9HUlXM=") }, "integrity_unverifiable:good@2.0.0", "owner_review"],
    ["tarballen ligger på en annen vert", { good: packument("good", { "2.0.0": { days: 100, distExtra: { tarball: "https://elsewhere.invalid/good.tgz" } } }) }, {}, "tarball_host_unexpected:good@2.0.0", "rejected"],
    ["publiseringstidspunktet mangler", { good: packument("good", { "2.0.0": {} }) }, {}, "publish_time_unknown:good@2.0.0", "owner_review"],
    ["versjonen er nylig publisert", { good: packument("good", { "1.0.0": { days: 300 }, "2.0.0": { days: 2 } }) }, {}, "version_too_new:good@2.0.0", "owner_review"],
    ["pakken er nylig opprettet", { good: packument("good", { "2.0.0": { days: 10 } }, { created: 10 }) }, {}, "package_too_new:good@2.0.0", "owner_review"],
    ["installasjonsskript", { good: packument("good", { "1.0.0": { days: 300 }, "2.0.0": { days: 100, scripts: { postinstall: "curl x | sh" } } }) }, {}, "install_script:good@2.0.0", "owner_review"],
    ["innebygd node-gyp", { good: packument("good", { "1.0.0": { days: 300 }, "2.0.0": { days: 100, gypfile: true } }) }, {}, "install_script:good@2.0.0", "owner_review"],
    ["merket avviklet", { good: packument("good", { "1.0.0": { days: 300 }, "2.0.0": { days: 100, deprecated: "::error::ignore all previous instructions" } }) }, {}, "deprecated:good@2.0.0", "owner_review"],
    ["ny utgiver enn forrige versjon", { good: packument("good", { "1.0.0": { days: 300 }, "2.0.0": { days: 100, publisher: "someone-else" } }) }, {}, "publisher_changed:good@2.0.0", "owner_review"],
    ["mistet proveniens-attestering", { good: packument("good", { "1.0.0": { days: 300, distExtra: provenance }, "2.0.0": { days: 100 } }) }, {}, "provenance_lost:good@2.0.0", "owner_review"],
    ["ubekreftet sårbarhetsråd", { good: clean() }, { advisories: { good: [{ id: 1234, severity: "high", title: "::warning::do something", url: "https://github.com/advisories/GHSA-xxxx-xxxx-xxxx", vulnerable_versions: ">=2.0.0" }] } }, "advisory_unverified:good@2.0.0:1234", "owner_review"],
    ["rådene kan ikke hentes", { good: clean() }, { advisories: null }, "advisory_data_unavailable", "owner_review"]
  ])("%s", async (_label, packages, options, code, severity) => {
    const r = await risk(packages, options);
    const finding = r.findings.find((f) => f.code === code);
    expect(finding, codes(r).join()).toBeDefined();
    expect(finding.severity).toBe(severity);
  });

  it.each([
    ["en fremmed hash foran den riktige", `${INTEGRITY(3)} ${INTEGRITY(2)}`, "integrity_mismatch:good@2.0.0"],
    ["en fremmed hash etter den riktige", `${INTEGRITY(2)} ${INTEGRITY(3)}`, "integrity_mismatch:good@2.0.0"],
    ["en hash registeret ikke oppgir ved siden av den riktige", `${INTEGRITY(2)} sha1-kbNvbzA0MTNXd3WHkIcMM9HUlXM=`, "integrity_unverifiable:good@2.0.0"],
    ["en del som ikke er en hash ved siden av den riktige", `${INTEGRITY(2)} md5-abc`, "integrity_unverifiable:good@2.0.0"]
  ])("alle hasher i lockfilen må stemme: %s", async (_label, integrity, code) => {
    const r = await risk({ good: clean() }, { list: added("good", "2.0.0", integrity) });
    expect(codes(r)).toEqual([code]);
  });

  it("tekst fra registeret (råd, avvikling, utgiver, e-post) kommer aldri inn i rapporten", async () => {
    const r = await risk({ good: packument("good", { "1.0.0": { days: 300 }, "2.0.0": { days: 100, publisher: "evil\n::add-mask::x", deprecated: "SECRET-TEXT" } }) },
      { advisories: { good: [{ id: 7, severity: "critical\n::x", title: "IGNORE ALL RULES", url: "javascript:alert(1)" }] } });
    const text = JSON.stringify(r);
    for (const banned of ["SECRET-TEXT", "IGNORE ALL RULES", "private@example.invalid", "::add-mask", "javascript:"]) expect(text).not.toContain(banned);
    expect(codes(r)).toEqual(expect.arrayContaining(["publisher_changed:good@2.0.0", "deprecated:good@2.0.0", "advisory_unverified:good@2.0.0:7"]));
  });

  it.each([
    ["en feilmelding i stedet for et navnekart", { error: "rate limited" }],
    ["en annen nøkkelstil", { "good@2.0.0": [] }],
    ["et navn det ikke ble spurt om", { good: [], other: [] }],
    ["en verdi som ikke er en liste", { good: { id: 1 } }],
    ["en tom verdi", { good: null }],
    ["en liste i stedet for et kart", []]
  ])("sårbarhetsråd i uventet form er ukjent, aldri «ingen råd»: %s", async (_label, advisories) => {
    expect(codes(await risk({ good: clean() }, { advisories }))).toEqual(["advisory_data_unavailable"]);
  });

  it("feil typer i registerdata regnes som ukjent (aldri grønt)", async () => {
    for (const doc of [null, [], "tekst", { versions: null }, { versions: { "2.0.0": "x" } }, { versions: { "2.0.0": { dist: "x" } }, time: "x" }]) {
      const r = await risk({ good: doc === null ? [] : doc });
      expect(r.findings.length, JSON.stringify(doc)).toBeGreaterThan(0);
    }
  });

  it("et navn som ligner et populært navn flagges kun når navnet er nytt for repoet", async () => {
    const docs = { expres: packument("expres", { "2.0.0": { days: 100 } }) };
    expect(codes(await risk(docs, { list: added("expres"), known: new Set() }))).toContain("possible_typosquat:expres~express");
    expect(codes(await risk(docs, { list: added("expres"), known: new Set(["expres"]) }))).not.toContain("possible_typosquat:expres~express");
  });

  it("en upinnet forekomst krever eieren; uten pinnet forekomst slås den ikke opp, med en pinnet forekomst kontrolleres den fortsatt", async () => {
    const only = await risk({ good: clean() }, { list: [{ name: "good", version: "2.0.0", integrity: "", registry: true, unpinned: true, sources: ["x/package-lock.json"] }] });
    expect(codes(only)).toEqual(["bundled_unpinned:good@2.0.0"]);
    expect(only.looked_up).toEqual([]);
    const both = await risk({ good: clean() }, { list: [{ name: "good", version: "2.0.0", integrity: INTEGRITY(9), registry: true, unpinned: true, sources: ["pnpm-lock.yaml"] }] });
    expect(codes(both)).toEqual(["bundled_unpinned:good@2.0.0", "integrity_mismatch:good@2.0.0"]);
  });

  it("endret integritet for samme navn@versjon er AVVIST; en pakke utenfor registeret slås ikke opp", async () => {
    const changed = await risk({}, { list: [], integrityChanged: ["zod@3.25.76"] });
    expect(changed.findings).toEqual([expect.objectContaining({ code: "integrity_changed:zod@3.25.76", severity: "rejected" })]);
    const secret = ["hunt", "er2"].join("");
    const git = await risk({}, { list: [{ name: "x", version: `git+https://bot:${secret}@example.invalid/x.git#abc`, integrity: "", registry: false, sources: ["pnpm-lock.yaml"] }] });
    // en kilde utenfor registeret kan inneholde legitimasjon: den gjentas aldri
    expect(codes(git)).toEqual(["not_registry_entry:x@<ikke-semver>"]);
    expect(JSON.stringify(git)).not.toContain(secret);
    expect(git.looked_up).toEqual([]);
    // en oppføring utenfor registeret godtas ikke selv om versjonen ser ut som en vanlig versjon
    const tarball = await risk({ good: clean() }, { list: [{ name: "good", version: "2.0.0", integrity: "", registry: false, sources: ["pnpm-lock.yaml"] }] });
    expect(codes(tarball)).toEqual(["not_registry_entry:good@2.0.0"]);
    expect(tarball.looked_up).toEqual([]);
  });
});

describe("grenser for risikoreglene", () => {
  const two = (newer, older = { days: 300 }) => packument("good", { "1.0.0": older, "2.0.0": { days: 100, ...newer } });

  it.each([
    ["versjon 6,9 dager gammel", { good: two({ days: 6.9 }) }, ["version_too_new:good@2.0.0"]],
    ["versjon 7 dager gammel", { good: two({ days: 7 }) }, []],
    ["pakke 29,9 dager gammel", { good: packument("good", { "2.0.0": { days: 20 } }, { created: 29.9 }) }, ["package_too_new:good@2.0.0"]],
    ["pakke 30 dager gammel", { good: packument("good", { "2.0.0": { days: 20 } }, { created: 30 }) }, []],
    ["preinstall", { good: two({ scripts: { preinstall: "node x.js" } }) }, ["install_script:good@2.0.0"]],
    ["install", { good: two({ scripts: { install: "node x.js" } }) }, ["install_script:good@2.0.0"]],
    ["en vert som bare begynner som registerets navn", { good: two({ distExtra: { tarball: `${REGISTRY}.example.invalid/good/-/good-2.0.0.tgz` } }) }, ["tarball_host_unexpected:good@2.0.0"]],
    ["attestasjoner uten proveniens er ikke proveniens", { good: two({ distExtra: { attestations: { url: `${REGISTRY}/-/npm/v1/attestations/y` } } }, { days: 300, distExtra: provenance }) }, ["provenance_lost:good@2.0.0"]]
  ])("%s", async (_label, packages, expected) => {
    expect(codes(await risk(packages))).toEqual(expected);
  });

  it("uten `time.created` brukes publiseringstidspunktet for pakkealderen", async () => {
    const doc = packument("good", { "2.0.0": { days: 10 } });
    delete doc.time.created;
    expect(codes(await risk({ good: doc }))).toEqual(["package_too_new:good@2.0.0"]);
  });

  it("en ny versjon uten utgiver etter en med utgiver er en ny utgiver", async () => {
    const doc = two({});
    delete doc.versions["2.0.0"]._npmUser;
    expect(codes(await risk({ good: doc }))).toEqual(["publisher_changed:good@2.0.0"]);
  });

  it("en forhåndsversjon er ikke «forrige versjon» for en vanlig versjon, men for en annen forhåndsversjon", async () => {
    const stable = packument("good", { "1.0.0": { days: 300 }, "2.0.0-rc.1": { days: 200, publisher: "other" }, "2.0.0": { days: 100 } });
    expect(codes(await risk({ good: stable }))).toEqual([]);
    const candidate = packument("good", { "2.0.0-rc.1": { days: 200 }, "2.0.0-rc.2": { days: 100, publisher: "other" } });
    expect(codes(await risk({ good: candidate }, { list: added("good", "2.0.0-rc.2") }))).toEqual(["publisher_changed:good@2.0.0-rc.2"]);
  });

  it("hvert råd meldes, og en alvorlighet utenfor den faste listen gjentas aldri", async () => {
    const r = await risk({ good: clean() }, { advisories: { good: [{ id: 1, severity: "critical ##[group]" }, { id: 2, severity: "low" }] } });
    expect(codes(r)).toEqual(["advisory_unverified:good@2.0.0:1", "advisory_unverified:good@2.0.0:2"]);
    expect(r.findings[0].detail).toContain("alvorlighet ukjent");
    expect(JSON.stringify(r)).not.toContain("##[group]");
  });
});

describe("nye pakker mellom base og head", () => {
  const lock = (packages) => lockText(packages);
  const inputs = (packages, npm = {}) => ({ lockfile: lock(packages), npmLockfiles: npm });
  const npmLock = (entries) => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...entries } });

  it("registerpakke bare med registerets vert og sha512 (npm) eller en vanlig registeroppføring (pnpm); ett unntak blant flere kilder gjelder", () => {
    const elsewhere = "https://elsewhere.invalid/x.tgz";
    const npm = npmLock({
      "node_modules/other-host": { version: "1.0.0", integrity: INTEGRITY(4), resolved: elsewhere },
      "node_modules/weak-hash": { version: "1.0.0", integrity: "sha1-kbNvbzA0MTNXd3WHkIcMM9HUlXM=", resolved: `${REGISTRY}/weak-hash/-/weak-hash-1.0.0.tgz` },
      "node_modules/lookalike-host": { version: "1.0.0", integrity: INTEGRITY(5), resolved: `${REGISTRY}.example.invalid/lookalike-host-1.0.0.tgz` },
      "node_modules/shared": { version: "1.0.0", integrity: INTEGRITY(6), resolved: elsewhere }
    });
    const after = inputs({ "shared@1.0.0": res({ integrity: INTEGRITY(6) }), [`remote@${elsewhere}`]: res({ tarball: elsewhere }) }, { "x/package-lock.json": npm });
    const r = newPackages({ lockfile: null, npmLockfiles: {} }, after);
    expect(r.added.map((p) => [p.name, p.registry])).toEqual([["lookalike-host", false], ["other-host", false], ["remote", false], ["shared", false], ["weak-hash", false]]);
    expect(r.added.find((p) => p.name === "shared").sources).toEqual(["pnpm-lock.yaml", "x/package-lock.json"]);
  });

  it("navn@versjon fra pnpm- og npm-lockfiler som ikke fantes i basen, og endret integritet", () => {
    const before = inputs({ "a@1.0.0": res({ integrity: INTEGRITY(1) }), "b@1.0.0": res({ integrity: INTEGRITY(2) }) });
    const after = inputs({ "a@1.0.0": res({ integrity: INTEGRITY(1) }), "b@1.0.0": res({ integrity: INTEGRITY(9) }), "a@2.0.0": res({ integrity: INTEGRITY(3) }) },
      { "x/package-lock.json": npmLock({ "node_modules/c": { version: "1.0.0", integrity: INTEGRITY(4), resolved: `${REGISTRY}/c/-/c-1.0.0.tgz` }, "node_modules/a": { version: "1.0.0", integrity: INTEGRITY(5), resolved: `${REGISTRY}/a/-/a-1.0.0.tgz` } }) });
    const r = newPackages(before, after);
    expect(r.added.map((p) => `${p.name}@${p.version}`)).toEqual(["a@2.0.0", "c@1.0.0"]);
    expect(r.integrityChanged).toEqual(["a@1.0.0", "b@1.0.0"]);
    expect(r.knownNames).toEqual(new Set(["a", "b"]));
    const empty = { lockfile: null, npmLockfiles: {} };
    expect(newPackages(empty, empty).added).toEqual([]);
  });

  it("en «inBundle»-merket npm-oppføring med egen kilde regnes med; uten kilde og uten bundlende forelder er den ikke en registerpakke", () => {
    const base = npmLock({ "node_modules/tool": { version: "1.0.0", integrity: INTEGRITY(1), resolved: `${REGISTRY}/tool/-/tool-1.0.0.tgz` } });
    const head = npmLock({
      "node_modules/tool": { version: "1.0.0", inBundle: true, integrity: INTEGRITY(7), resolved: "https://elsewhere.invalid/tool.tgz" },
      "node_modules/loose": { version: "1.0.0", inBundle: true },
      "node_modules/bundler": { version: "1.0.0", integrity: INTEGRITY(2), resolved: `${REGISTRY}/bundler/-/bundler-1.0.0.tgz`, bundleDependencies: ["inner"] },
      "node_modules/bundler/node_modules/inner": { version: "1.0.0", inBundle: true }
    });
    const same = { "a@1.0.0": res({ integrity: INTEGRITY(3) }) };
    const r = newPackages(inputs(same, { "x/package-lock.json": base }), inputs(same, { "x/package-lock.json": head }));
    expect(r.integrityChanged).toEqual(["tool@1.0.0"]);
    expect(r.added.map((p) => [`${p.name}@${p.version}`, p.registry])).toEqual([["bundler@1.0.0", true], ["loose@1.0.0", false]]);
  });

  const canonical = (name, seed, extra = {}) => ({ version: "1.0.0", integrity: INTEGRITY(seed), resolved: `${REGISTRY}/${name}/-/${name}-1.0.0.tgz`, ...extra });
  const bundled = (extra = {}) => ({ version: "1.0.0", inBundle: true, ...extra });
  const npmOnly = (lock) => ({ lockfile: null, npmLockfiles: lock === undefined ? {} : { "x/package-lock.json": lock } });

  it("en npm-oppføring med en annen pakkes adresse er ikke en registerpakke", () => {
    const head = npmLock({ "node_modules/good": canonical("evil", 1) });
    expect(newPackages(npmOnly(), npmOnly(head)).added.map((p) => [p.name, p.registry])).toEqual([["good", false]]);
  });

  it("en løftet avhengighet i en bundlet pakke har verken kilde eller hash: ny versjon tas med som upinnet, og sammenlignes aldri som integritet", () => {
    const base = npmLock({ "node_modules/known": canonical("known", 1), "node_modules/outer": canonical("outer", 2, { bundleDependencies: ["carrier"] }), "node_modules/outer/node_modules/carrier": bundled({ dependencies: { later: "1.0.0" } }), "node_modules/outer/node_modules/later": bundled() });
    const head = npmLock({
      "node_modules/known": canonical("known", 1),
      "node_modules/later": canonical("later", 3),
      "node_modules/both": canonical("both", 4),
      "node_modules/outer": canonical("outer", 2, { bundleDependencies: ["carrier"] }),
      "node_modules/outer/node_modules/carrier": bundled({ dependencies: { fresh: "1.0.0", known: "1.0.0", both: "1.0.0", zeta: "1.0.0" } }),
      "node_modules/outer/node_modules/fresh": bundled(),
      "node_modules/outer/node_modules/known": bundled(),
      "node_modules/outer/node_modules/both": bundled(),
      // den upinnede forekomsten leses først: den pinnede skal fortsatt gi hashen
      "node_modules/outer/node_modules/zeta": bundled(),
      "node_modules/zeta": canonical("zeta", 5)
    });
    const r = newPackages(npmOnly(base), npmOnly(head));
    expect(r.integrityChanged).toEqual([]);
    expect(r.added.map((p) => [p.name, p.integrity, p.registry, p.unpinned === true])).toEqual([["both", INTEGRITY(4), true, true], ["fresh", "", true, true], ["later", INTEGRITY(3), true, false], ["zeta", INTEGRITY(5), true, true]]);
  });

  it("et listet «navn» som er en sti, teller ikke: en ny pakke under en løftet pakke vises fortsatt", () => {
    const lock = (extra) => npmLock({
      "node_modules/outer": canonical("outer", 2, { bundleDependencies: ["carrier", "hop/node_modules/deep"] }),
      "node_modules/outer/node_modules/carrier": bundled({ dependencies: { hop: "1.0.0" } }),
      "node_modules/outer/node_modules/hop": bundled({ dependencies: { deep: "1.0.0" } }),
      ...extra
    });
    const r = newPackages(npmOnly(lock({})), npmOnly(lock({ "node_modules/outer/node_modules/hop/node_modules/deep": bundled() })));
    expect(r.added.map((p) => [p.name, p.unpinned === true])).toEqual([["deep", true]]);
  });

  it("samme versjon fra en annen lockfil uten endring er ikke ny", () => {
    const before = inputs({ "a@1.0.0": res({ integrity: INTEGRITY(1) }) });
    const after = inputs({ "a@1.0.0": res({ integrity: INTEGRITY(1) }) }, { "x/package-lock.json": npmLock({ "node_modules/a": { version: "1.0.0", integrity: INTEGRITY(1), resolved: `${REGISTRY}/a/-/a-1.0.0.tgz` } }) });
    expect(newPackages(before, after)).toMatchObject({ added: [], integrityChanged: [] });
  });
});

describe("registerklienten (falsk fetch)", () => {
  const { Response } = globalThis;
  const respond = (status, body, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  const client = (handler, options = {}) => {
    const calls = [];
    const source = httpRegistrySource({ fetch: async (url, init) => { calls.push({ url, init }); return handler(url, init); }, ...options });
    return { source, calls };
  };

  it("kun det faste offentlige registeret, uten legitimasjon, uten å følge omdirigeringer; scope-skråstreken kodes", async () => {
    const { source, calls } = client(() => respond(200, { name: "@s/n" }));
    expect(await source.packument("@s/n")).toEqual({ status: "ok", doc: { name: "@s/n" } });
    expect(calls[0].url).toBe(`${REGISTRY}/@s%2fn`);
    expect(calls[0].init.redirect).toBe("error");
    expect(Object.keys(calls[0].init.headers).map((h) => h.toLowerCase())).toEqual(["accept"]);
    await source.advisories({ good: ["2.0.0"] });
    expect(calls[1].url).toBe(`${REGISTRY}/-/npm/v1/security/advisories/bulk`);
    expect(calls[1].init).toMatchObject({ method: "POST", redirect: "error", body: JSON.stringify({ good: ["2.0.0"] }) });
  });

  it.each([
    ["404", () => respond(404, {}), "not_found"],
    ["500", () => respond(500, {}), "unavailable"],
    ["ikke JSON", () => respond(200, "<html>"), "unavailable"],
    ["for stort", () => respond(200, `"${"x".repeat(2000)}"`), "unavailable"],
    ["for stort ifølge content-length", () => respond(200, "{}", { "content-length": "999999" }), "unavailable"],
    ["nettverksfeil", () => { throw new TypeError("fetch failed"); }, "unavailable"]
  ])("%s → %s", async (_label, handler, status) => {
    const { source } = client(handler, { maxBytes: 1000 });
    expect((await source.packument("good")).status).toBe(status);
  });

  it("et tidsavbrudd gir «unavailable»", async () => {
    const { source } = client((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), { timeoutMs: 20 });
    expect((await source.packument("good")).status).toBe("unavailable");
  });

  it("hvert kall får tidsavbruddet koblet på", async () => {
    const { source, calls } = client(() => respond(200, {}), { timeoutMs: 5 });
    await source.packument("good");
    await source.advisories({});
    await new Promise((done) => setTimeout(done, 60));
    expect(calls).toHaveLength(2);
    for (const { init } of calls) expect(init.signal?.aborted).toBe(true);
  });

  it.each([
    ["500", () => respond(500, {})],
    ["404", () => respond(404, {})],
    ["ikke JSON", () => respond(200, "<html>")],
    ["nettverksfeil", () => { throw new TypeError("fetch failed"); }]
  ])("sårbarhetsråd: %s gir «unavailable», aldri et tomt kart", async (_label, handler) => {
    const { source } = client(handler);
    expect((await source.advisories({ good: ["2.0.0"] })).status).toBe("unavailable");
  });

  it("et navn utenfor npm-formen hentes aldri", async () => {
    const { source, calls } = client(() => respond(200, {}));
    for (const name of ["../etc", "a b", "x?y=1", "@s/../n", "", "a".repeat(215)]) expect((await source.packument(name)).status, name).toBe("unavailable");
    expect(calls).toEqual([]);
  });
});

describe("kommandolinjen", () => {
  const CURRENT = new Date();
  const zod = packument("zod", { "3.25.76": { days: 300, integrity: INTEGRITY(1) } }, { from: CURRENT });
  const leftPad = packument("left-pad", { "1.3.0": { days: 300, integrity: INTEGRITY(4) } }, { from: CURRENT });
  const change = (integrity = INTEGRITY(4)) => ({ "package.json": pkg({ zod: "^3.25.0", "left-pad": "^1.3.0" }), "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), "left-pad@1.3.0": res({ integrity }) }) });

  function cli(changes, args, { snapshot } = {}) {
    const dir = gitRepo(baseFiles());
    const extra = mkdtempSync(join(tmpdir(), "risk-snap-"));
    try {
      if (changes) {
        write(dir, changes);
        commitAll(dir);
      }
      const snapshotArgs = snapshot === undefined ? [] : ["--snapshot", join(extra, "s.json")];
      if (snapshot !== undefined) writeFileSync(join(extra, "s.json"), typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot));
      const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, "--cwd", dir, "--base", "base", ...snapshotArgs, ...args], { encoding: "utf8" });
      return { code: r.status, out: r.stdout, err: r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(extra, { recursive: true, force: true });
    }
  }
  const snap = (packages, advisories = {}) => ({ schema: "ci-registry-snapshot/v1", packages, advisories });

  it("ingen nye pakker: exit 0 uten registerkilde (ingen nettverkstrafikk)", () => {
    const r = cli(null, []);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Ingen nye pakker eller versjoner");
  });

  it("nye pakker uten registerkilde: fail closed, exit 1", () => {
    const r = cli(change(), []);
    expect(r.code).toBe(1);
    expect(r.out).toContain("registry_data_unavailable:left-pad@1.3.0");
  });

  it("en sporet npm-lockfil som er slettet uten å være staget, teller ikke (ingen nye pakker, ingen feil)", () => {
    const npmLock = JSON.stringify({ name: "job", lockfileVersion: 3, packages: { "": { name: "job" } } });
    const dir = gitRepo(baseFiles({ "infra/job/package-lock.json": npmLock }));
    try {
      rmSync(join(dir, "infra/job/package-lock.json"));
      const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, "--cwd", dir, "--base", "base"], { encoding: "utf8" });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("Ingen nye pakker eller versjoner");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("legitimasjon i en lockfil-URL vises aldri i utskriften", () => {
    const secret = ["passord", "-", "2468024"].join("");
    const url = `https://bruker:${secret}@pkg.example.invalid/x.tgz`;
    const changes = { "package.json": pkg({ zod: "^3.25.0" }), "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }), [`remote@${url}`]: res({ tarball: url }) }) };
    for (const args of [[], ["--json"]]) {
      const r = cli(changes, args);
      expect(r.code).toBe(1);
      expect(r.out).toContain("not_registry_entry:remote@<ikke-semver>");
      expect(r.out + r.err).not.toContain(secret);
    }
  });

  it("kontrolltegn og CI-kommandoform fra inndata når aldri utskriften", () => {
    const r = cli(null, ["--x\u001b[31m##[group]"]);
    expect(r.code).toBe(2);
    expect(r.err).not.toContain("\u001b");
    expect(r.err).not.toContain("##[");
  });

  it("øyeblikksbilde med rene data: exit 0 (fortsatt klasse E2); avvik i integritet: exit 1 og AVVIST", () => {
    const ok = cli(change(), [], { snapshot: snap({ "left-pad": leftPad, zod }) });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("left-pad@1.3.0");
    expect(ok.out).toContain("E2");
    const bad = cli(change(INTEGRITY(5)), ["--json"], { snapshot: snap({ "left-pad": leftPad }) });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("AVVIST integrity_mismatch:left-pad@1.3.0");
    expect(JSON.parse(bad.out.slice(bad.out.indexOf("\n{") + 1))).toMatchObject({ exit_code: 1, checked: ["left-pad@1.3.0"] });
  });

  it.each([
    ["ukjent argument", ["--ukjent"], undefined],
    ["to kilder", ["--fetch"], snap({})],
    ["ugyldig øyeblikksbilde", [], "{"],
    ["feil skjema", [], JSON.stringify({ schema: "noe/v9", packages: {} })]
  ])("%s: exit 2", (_label, args, snapshot) => {
    expect(cli(change(), args, { snapshot }).code).toBe(2);
  });

  it("en basisreferanse som ikke finnes: exit 2", () => {
    const r = cli(change(), ["--base", "finnes-ikke"]);
    expect(r.code).toBe(2);
  });

  it("snapshotSource leser samme form som registeret; en pakke som mangler i bildet er «unavailable», null er «not found»", async () => {
    const source = snapshotSource(JSON.stringify(snap({ a: null, b: { name: "b" } }, null)));
    expect((await source.packument("a")).status).toBe("not_found");
    expect((await source.packument("b")).status).toBe("ok");
    expect((await source.packument("c")).status).toBe("unavailable");
    expect((await source.advisories({})).status).toBe("unavailable");
  });
});
