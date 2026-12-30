import { beforeAll, describe, expect, it } from "vitest";
import {
  EXPLICIT_RUNTIME_ENTRIES, TEST_SUPPORT, componentDigestLines, operationalText, programComponents, runtimeEntries, unwiredDigestLines, unwiredFiles, unwiredViolations, webFiles,
  type ProgramComponentState, type UnwiredInput, type UnwiredRegister, type UnwiredWaiver
} from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { reach, repoView, type RepoView } from "../support/wiring-graph.ts";

/**
 * WP-CRIT1 AC1: hver produksjonsfil med kjørende kode er enten nådd fra en kjørende sammensetning, eller står i `config/system/unwired-waivers.json` med begrunnelse, eier-WP og utløpsdato.
 * Grafen leses med TypeScript-parseren (symbolnivå gjennom tønner, se `support/wiring-graph.ts`). Hver regel har et rødbevis under: en bevisst brutt kopi i minnet, ingenting skrives.
 *
 * PINNENE: antall og fingeravtrykk står HER, ikke i JSON-en. Å koble en fil inn krever at raden fjernes og pinnen senkes i samme commit; å legge til en waiver er en synlig endring her.
 * Ny verdi: testfeilen viser den beregnede.
 */
const PINNED = {
  waivedFiles: 117,
  waivedFilesDigest: "61ec9d1219aef010c213dcbaec116f87637d7b8c1e3d85056c228b3d59a7470c",
  components: 15,
  componentsDigest: "20c6f6d5dea7cb9961cdc7f63b135ad5108569634f1a57b5dcb83e344da538a8"
};

const register = readConfig<UnwiredRegister>("unwired-waivers.json");
const owners = knownOwnerWps();
const components = programComponents();
let operations = "";
const referenced = (entry: string): boolean => operations.includes(entry) || (/-main\.ts$/.test(entry) && operations.includes(entry.slice(entry.lastIndexOf("/") + 1)));

beforeAll(() => {
  operations = operationalText();
});

function input(overrides: Partial<UnwiredInput> = {}): UnwiredInput {
  return {
    view: repoView(), register, components, rules: { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners }, referenced, webFiles: webFiles(), ...overrides
  };
}

const read = (file: string): string => repoView().read(file);
const violations = (overrides: Partial<UnwiredInput> = {}): string[] => unwiredViolations(input(overrides));
const edited = (file: string, edit: (text: string) => string, extra: Record<string, string> = {}): RepoView => repoView({ [file]: edit(read(file)), ...extra });
const withWaivers = (edit: (rows: UnwiredWaiver[]) => UnwiredWaiver[]): UnwiredRegister => ({ ...register, waivers: edit([...register.waivers]) });
const patchWaiver = (id: string, patch: Partial<UnwiredWaiver>): UnwiredRegister => withWaivers((rows) => rows.map((w) => (w.id === id ? { ...w, ...patch } : w)));
const MAIN = "apps/api/src/main.ts";
const ORPHAN = "modules/core/src/services/zz-orphan.ts";

describe("AC1: ukoblet produksjonskode (ekte kilder)", () => {
  it("ingen brudd: hver ukoblet fil har en gyldig waiver, ingen waiver er foreldet, og grafen er komplett", () => {
    expect(violations()).toEqual([]);
  });

  it("antall og fingeravtrykk er pinnet (ratchet: kan bare gå ned; en ny eller endret rad er en synlig endring her)", () => {
    const files = register.waivers.reduce((n, w) => n + w.files.length, 0);
    expect(files).toBe(PINNED.waivedFiles);
    expect(digestOf(unwiredDigestLines(register))).toBe(PINNED.waivedFilesDigest);
    expect(register.components.length).toBe(PINNED.components);
    expect(digestOf(componentDigestLines(register))).toBe(PINNED.componentsDigest);
  });

  it("grafen er ikke tom: den ser hele produksjonsflaten, og kjente koblede og ukoblede filer havner riktig", () => {
    const view = repoView();
    const { files, reached } = unwiredFiles(view);
    expect(view.files.length).toBeGreaterThan(1000);
    expect(reached.size).toBeGreaterThan(700);
    for (const wired of ["apps/api/src/server.ts", "modules/core/src/services/event-writer.ts", "modules/erasure/src/erasure-service.ts"]) expect(reached, wired).toContain(wired);
    for (const unwired of ["modules/context/src/service.ts", "modules/self-modification/src/service.ts"]) expect(files, unwired).toContain(unwired);
    for (const entry of EXPLICIT_RUNTIME_ENTRIES) expect(runtimeEntries(view), entry).toContain(entry);
    expect(runtimeEntries(view)).toContain("apps/api/src/org-admin-main.ts");
  });
});

describe("AC1: rødbevis (hver regel biter mot en bevisst brutt kopi)", () => {
  it("en ny fil som ingen importerer feller vakten", () => {
    expect(violations({ view: repoView({ [ORPHAN]: "export const zzOrphan = 1;\n" }) })).toEqual([`unwired_without_waiver:${ORPHAN}`]);
  });

  it("en re-eksport fra en tønne kobler ikke; et navngitt import fra en sammensetning gjør det (symbolnivå)", () => {
    const index = "modules/core/src/index.ts";
    const files = { [ORPHAN]: "export const zzOrphan = 1;\n", [index]: `${read(index)}\nexport * from "./services/zz-orphan.ts";\n` };
    expect(violations({ view: repoView(files) })).toEqual([`unwired_without_waiver:${ORPHAN}`]);
    const imported = { ...files, [MAIN]: `import { zzOrphan } from "@jarvis/core";\nvoid zzOrphan;\n${read(MAIN)}` };
    expect(violations({ view: repoView(imported) })).toEqual([]);
  });

  it("dynamisk import() og new URL(..., import.meta.url) kobler hele målfilen", () => {
    for (const reference of ['void import("../../../modules/core/src/services/zz-orphan.ts");', 'void new URL("../../../modules/core/src/services/zz-orphan.ts", import.meta.url);']) {
      const view = edited(MAIN, (text) => `${text}\n${reference}\n`, { [ORPHAN]: "export const zzOrphan = 1;\n" });
      expect(violations({ view }), reference).toEqual([]);
    }
  });

  it("fjernes den eneste koblingen til en fil, blir filen meldt ukoblet", () => {
    const view = repoView();
    const { reached } = unwiredFiles(view);
    const importers = new Map<string, Set<string>>();
    for (const file of reached) {
      const info = view.module(file);
      for (const spec of [...info.imports.map((i) => i.spec), ...info.reexports.map((r) => r.spec), ...info.starExports, ...info.dynamic]) {
        const target = view.resolve(file, spec);
        if (typeof target === "string") importers.set(target, (importers.get(target) ?? new Set()).add(file));
      }
    }
    const main = view.module(MAIN);
    const victim = main.imports
      .map((i) => ({ spec: i.spec, target: view.resolve(MAIN, i.spec) }))
      .find((x) => x.spec.startsWith("./") && typeof x.target === "string" && importers.get(x.target)?.size === 1);
    expect(victim, "main.ts har ikke lenger en lokal fil med bare én importør: velg et annet rødbevis").toBeDefined();
    const broken = edited(MAIN, (text) => text.replaceAll(`from "${victim!.spec}"`, 'from "node:fs"'));
    expect(violations({ view: broken })).toContain(`unwired_without_waiver:${victim!.target as string}`);
  });

  it("en waiver for en fil som NÅ er koblet er foreldet og feller vakten", () => {
    const view = edited(MAIN, (text) => `${text}\nimport "../../../modules/memory/src/export.ts";\n`);
    expect(violations({ view })).toContain("waiver_stale_wired:memory-export:modules/memory/src/export.ts");
  });

  it("utløpt waiver feller vakten fra dagen etter utløpsdatoen (inklusiv dato)", () => {
    const rules = { maxExpiry: MAX_EXPIRY, owners };
    expect(violations({ rules: { ...rules, today: "2027-03-31" } })).toEqual([]);
    const later = violations({ rules: { ...rules, today: "2027-04-01" } });
    expect(later).toContain("waiver_expired:context-engine:2027-03-31");
    expect(later).toContain("waiver_expired:core.erasure:2027-03-31");
    expect(later.every((v) => v.startsWith("waiver_expired:"))).toBe(true);
  });

  it("uekte waiver-rader feller vakten: ukjent eier, for kort begrunnelse, ugyldig eller for fjern dato, ukjent type", () => {
    expect(violations({ register: patchWaiver("memory-export", { owner_wp: "WP-FINNES-IKKE" }) })).toEqual(["waiver_owner_unknown:memory-export:WP-FINNES-IKKE"]);
    expect(violations({ register: patchWaiver("memory-export", { reason: "kort" }) })).toEqual(["waiver_reason_short:memory-export"]);
    expect(violations({ register: patchWaiver("memory-export", { expires: "2027-02-30" }) })).toEqual(["waiver_bad_date:memory-export:2027-02-30"]);
    expect(violations({ register: patchWaiver("memory-export", { expires: "2099-01-01" }) })).toEqual(["waiver_horizon:memory-export:2099-01-01"]);
    expect(violations({ register: patchWaiver("memory-export", { kind: "annet" as never }) })).toEqual(["waiver_bad_kind:memory-export:annet"]);
  });

  it("waiver mot en fil som ikke finnes, mot feil type og dobbelt ført fil feller vakten", () => {
    const unknown = violations({ register: patchWaiver("memory-export", { files: ["modules/memory/src/finnes-ikke.ts"] }) }).sort();
    expect(unknown).toEqual(["unwired_without_waiver:modules/memory/src/export.ts", "waiver_unknown_file:memory-export:modules/memory/src/finnes-ikke.ts"]);
    expect(violations({ register: patchWaiver("memory-export", { kind: "tooling" }) })).toEqual(["waiver_not_tooling:memory-export:modules/memory/src/export.ts"]);
    expect(violations({ register: patchWaiver("memory-export", { kind: "frozen" }) })).toEqual(["waiver_not_frozen:memory-export:modules/memory/src/export.ts"]);
    const duplicate = withWaivers((rows) => [...rows, { ...rows[0]!, id: "kopi" }]);
    expect(violations({ register: duplicate })).toContain(`waiver_duplicate_file:${register.waivers[0]!.files[0]}`);
    expect(violations({ register: withWaivers((rows) => rows.filter((w) => w.id !== "memory-export")) })).toEqual(["unwired_without_waiver:modules/memory/src/export.ts"]);
  });

  it("en built_unwired-komponent uten rad, og en rad for en komponent som ikke lenger er built_unwired, feller vakten", () => {
    const flipped: ProgramComponentState[] = components.map((c) => (c.id === "core.memory" ? { ...c, runtime_state: "built_unwired" } : c));
    expect(violations({ components: flipped })).toEqual(["component_without_waiver:core.memory"]);
    const activated: ProgramComponentState[] = components.map((c) => (c.id === "mc.empire-core" ? { ...c, runtime_state: "active" } : c));
    expect(violations({ components: activated })).toEqual(["component_waiver_stale:mc.empire-core"]);
    const without = { ...register, components: register.components.filter((c) => c.id !== "sys.flows") };
    expect(violations({ register: without })).toEqual(["component_without_waiver:sys.flows"]);
  });

  it("uoppløst import og beregnet dynamisk import gjør grafen ufullstendig og feller vakten", () => {
    const missing = edited(MAIN, (text) => `import { x } from "./finnes-ikke.ts";\n${text}`);
    expect(violations({ view: missing })).toContain(`graph:unresolved:${MAIN}:./finnes-ikke.ts`);
    const computed = edited(MAIN, (text) => `${text}\nvoid import(process.env["ZZ"] as string);\n`);
    expect(violations({ view: computed })).toContain(`graph:computed_import:${MAIN}:process.env["ZZ"] as string`);
  });

  it("en kjørende inngang får ikke nå test-støtte", () => {
    const view = edited(MAIN, (text) => `${text}\nimport "../../../modules/health/src/fake-source.ts";\n`);
    expect(violations({ view })).toContain("test_support_reached:modules/health/src/fake-source.ts");
    expect(violations({ testSupport: [...TEST_SUPPORT, "modules/finnes-ikke/"] })).toEqual(["test_support_stale:modules/finnes-ikke/"]);
  });

  it("en ny operatør-CLI uten spor i driften feller vakten; en fil i apps/web ingen lenker til gjør det også", () => {
    const view = repoView({ "apps/api/src/zz-orphan-main.ts": "console.log(1);\n" });
    expect(violations({ view })).toEqual(["entry_unreferenced:apps/api/src/zz-orphan-main.ts"]);
    const page = repoView({ "apps/web/zz.html": "<!doctype html>\n" });
    expect(violations({ view: page, webFiles: [...webFiles(), "apps/web/zz.html"] })).toEqual(["web_unreferenced:apps/web/zz.html"]);
  });

  it("verktøy-innganger gjør ikke koden koblet: uten main.ts ville de ikke telt, og de teller kun for tooling-waivere", () => {
    const view = repoView();
    const tooling = reach(view, ["packages/contracts/scripts/program-index.ts"]).reached;
    const { files } = unwiredFiles(view);
    const scan = "packages/contracts/src/program/scan.ts";
    expect(tooling).toContain(scan);
    expect(files).toContain(scan);
  });

  it("pinnen biter: en forlenget utløpsdato eller en flyttet fil gir et annet fingeravtrykk", () => {
    const extended = patchWaiver("memory-export", { expires: "2027-12-31" });
    expect(digestOf(unwiredDigestLines(extended))).not.toBe(PINNED.waivedFilesDigest);
    const moved = patchWaiver("memory-export", { files: ["modules/memory/src/index.ts"] });
    expect(digestOf(unwiredDigestLines(moved))).not.toBe(PINNED.waivedFilesDigest);
  });
});
