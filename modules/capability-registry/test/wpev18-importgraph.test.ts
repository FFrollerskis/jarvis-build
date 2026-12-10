import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as barrel from "../src/index.ts";
import * as writer from "../src/writer.ts";
import { importsOf, PKG, readFiles, ROOT, rel, walk } from "./support/ast.ts";

/**
 * WP-EV18 K6: IMPORTGRAF-VAKT (AST). Skrive-API-et (`CapabilityLifecycleService`, seeding, SQL-skrivelaget) eksporteres ikke fra lese-flaten; bare LISTEDE kallere kan importere `@jarvis/capability-registry/writer`, og
 * `modules/{tool-gateway,policy,core}` importerer aldri pakken. Registeret er DORMANT: utenfor pakken selv finnes INGEN importør (heller ikke i `apps/*`); en ny importør er en bevisst, synlig endring i listene under.
 */

/** De ENESTE filene utenfor pakken som får importere skrive-flaten. Tom: registeret er ikke koblet (EV18b/EV18c legger til sine kallere HER, med begrunnelse i PR-en). */
const ALLOWED_WRITER_IMPORTERS: readonly string[] = [];
/** De ENESTE filene utenfor pakken som får importere lese-flaten (`@jarvis/capability-registry`). Tom av samme grunn. */
const ALLOWED_READER_IMPORTERS: readonly string[] = [];
/** Aldri, uansett liste: disse delene kan ikke avhenge av registeret (syklus og beslutningsvei). */
const NEVER_IMPORT_ROOTS = ["modules/tool-gateway", "modules/policy", "modules/core", "packages/contracts"];

const PACKAGE_NAME = "@jarvis/capability-registry";
const isPackageSpecifier = (s: string): boolean => s === PACKAGE_NAME || s.startsWith(`${PACKAGE_NAME}/`);
/** En relativ sti som peker inn i pakkens kildekode (`../../capability-registry/src/...`). */
const isInternalPath = (s: string): boolean => /(^|\/)capability-registry\/src\//.test(s) || /(^|\/)capability-registry$/.test(s);

const SCOPE = ["apps", "modules", "packages", "ops", "infra"] as const;
const outside = readFiles(SCOPE).filter((f) => !f.path.startsWith("modules/capability-registry/") && f.text.includes("capability-registry"));

interface Hit {
  readonly file: string;
  readonly specifier: string;
  readonly typeOnly: boolean;
}

const hits: Hit[] = [];
for (const f of outside) {
  for (const ref of importsOf(f.text, f.path)) {
    if (ref.specifier !== null && (isPackageSpecifier(ref.specifier) || isInternalPath(ref.specifier))) hits.push({ file: f.path, specifier: ref.specifier, typeOnly: ref.typeOnly });
  }
}

describe("pakkens inngangspunkter", () => {
  it("er nøyaktig `.` (lese-flaten) og `./writer` (skrive-flaten)", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports).toEqual({ ".": "./src/index.ts", "./writer": "./src/writer.ts" });
  });

  it("lese-flaten (`src/index.ts`) re-eksporterer kun de lese-trygge filene, aldri service/store/writer", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "index.ts"), "utf8"), "index.ts");
    const specifiers = refs.map((r) => r.specifier).sort();
    expect(specifiers).toEqual(["./drift.ts", "./errors.ts", "./lifecycle.ts", "./ports.ts", "./reader.ts", "./risk.ts", "./skill.ts"]);
    for (const r of refs) expect(r.kind).toBe("export");
  });

  it("lese-flaten eksporterer ingen skrive-symboler (kjøretidsnavn)", () => {
    const names = Object.keys(barrel);
    for (const forbidden of ["CapabilityLifecycleService", "EventWriterPublisher", "baselineDigest", "supersedeKey", "chainIsIntact", "seedBaseline", "canonicalJson", "plainCopy", "mapDatabaseError"]) expect(names).not.toContain(forbidden);
    for (const name of names) {
      expect(name).not.toMatch(/Lifecycle|Writer|Publisher|^seed|^insert|^lock|^activate|^approve|^promote/i);
    }
  });

  it("skrive-flaten eksporterer kun tjenesten, utsenderen og digest-funksjonen", () => {
    expect(Object.keys(writer).sort()).toEqual(["CapabilityLifecycleService", "EventWriterPublisher", "baselineDigest", "supersedeKey"]);
  });

  it("leseren importerer kun lese-funksjoner (pluss forespørselsinnsettingen) fra SQL-laget", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "reader.ts"), "utf8"), "reader.ts").filter((r) => r.specifier === "./store.ts");
    expect(refs).toHaveLength(1);
    const allowed = new Set(["findSkillById", "insertReviewRequest", "listSkills", "readHead", "readTransitionsSince", "versionHeads", "SkillRow", "VersionHead"]);
    for (const name of refs[0]!.names) expect(allowed.has(name), name).toBe(true);
  });

  it("internt: service.ts importeres kun av writer.ts, store.ts kun av service.ts og reader.ts", () => {
    const importers = (target: string): string[] => {
      const out: string[] = [];
      for (const file of walk(join(PKG, "src"))) {
        const refs = importsOf(readFileSync(file, "utf8"), file);
        if (refs.some((r) => r.specifier === target)) out.push(rel(file).replace("modules/capability-registry/src/", ""));
      }
      return out.sort();
    };
    expect(importers("./service.ts")).toEqual(["writer.ts"]);
    expect(importers("./store.ts")).toEqual(["reader.ts", "service.ts"]);
    expect(importers("./writer.ts")).toEqual([]);
  });
});

describe("hvem importerer registeret", () => {
  const importersOf = (pred: (h: Hit) => boolean): string[] => [...new Set(hits.filter(pred).map((h) => h.file))].sort();

  it("bare listede kallere importerer skrive-flaten (`/writer`, service, store)", () => {
    const writerImporters = importersOf((h) => h.specifier.startsWith(`${PACKAGE_NAME}/writer`) || /\/src\/(writer|service|store)(\.ts)?$/.test(h.specifier));
    expect(writerImporters).toEqual([...ALLOWED_WRITER_IMPORTERS].sort());
  });

  it("bare listede kallere importerer lese-flaten (pakken er DORMANT: ingen importør i apps/*)", () => {
    const readerImporters = importersOf((h) => h.specifier === PACKAGE_NAME || /\/src\/(index|reader|drift|risk|skill|lifecycle|errors|ports)(\.ts)?$/.test(h.specifier));
    expect(readerImporters).toEqual([...ALLOWED_READER_IMPORTERS].sort());
    expect(hits.filter((h) => h.file.startsWith("apps/"))).toEqual([]);
  });

  it("tool-gateway, policy, core og contracts importerer ALDRI pakken (ingen syklus, ingen beslutningsvei)", () => {
    for (const root of NEVER_IMPORT_ROOTS) expect(hits.filter((h) => h.file.startsWith(`${root}/`)), root).toEqual([]);
  });

  it("ingen annen pakke deklarerer pakken som avhengighet (package.json)", () => {
    const manifests = readFiles(["apps", "modules", "packages", "ops"], /^package\.json$/).filter((f) => !f.path.startsWith("modules/capability-registry/"));
    expect(manifests.length).toBeGreaterThan(10);
    for (const m of manifests) {
      const json = JSON.parse(m.text) as Record<string, Record<string, string> | undefined>;
      for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) expect(Object.keys(json[section] ?? {}), `${m.path} ${section}`).not.toContain(PACKAGE_NAME);
    }
  });

  it("ingen beregnet (ikke-bokstavelig) dynamisk import i pakkens kildekode", () => {
    for (const file of walk(join(PKG, "src"))) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) expect(ref.specifier, `${rel(file)} ${ref.kind}`).not.toBeNull();
    }
  });
});

describe("vitest-aliasene (rotens vitest.config.ts)", () => {
  const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");

  it("har begge aliasene, med subpath-en FØR hovedinngangen (ellers sluker prefikset subpath-en)", () => {
    const writerAt = config.indexOf('"@jarvis/capability-registry/writer"');
    const mainAt = config.indexOf('"@jarvis/capability-registry"');
    expect(writerAt).toBeGreaterThan(-1);
    expect(mainAt).toBeGreaterThan(-1);
    expect(writerAt).toBeLessThan(mainAt);
    expect(config).toContain("modules/capability-registry/src/writer.ts");
    expect(config).toContain("modules/capability-registry/src/index.ts");
  });
});
