import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../src/paths.ts";
import {
  EXPLICIT_RUNTIME_ENTRIES, TOOLING_ENTRIES, componentDigestLines, entryReferenced, operationalText, programComponents, runtimeEntries, unwiredDigestLines, unwiredFiles, unwiredViolations, webFiles,
  type ComponentWaiver, type UnwiredInput, type UnwiredRegister, type UnwiredWaiver
} from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, syntheticView, type RepoView } from "../support/wiring-graph.ts";
import { SYNTHETIC_RULES, syntheticWaiver } from "../support/synthetic.ts";

/**
 * WP-CRIT1 AC1: hver produksjonsfil med kjørende kode er enten nådd fra en kjørende sammensetning, eller står i `config/system/unwired-waivers.json` med begrunnelse, eier-WP og utløpsdato.
 * Grafen leses med TypeScript-parseren (symbolnivå gjennom tønner, se `support/wiring-graph.ts`). Hver regel har et rødbevis under, mot et SYNTETISK repo i minnet: ingenting skrives, og
 * rødbevisene avhenger verken av dagens rader eller av datoen.
 *
 * PINNENE: antall og fingeravtrykk står HER, ikke i JSON-en. Å koble en fil inn krever at raden fjernes og pinnen senkes i samme commit; å legge til en waiver er en synlig endring her.
 * Ny verdi: testfeilen viser den beregnede.
 * WP-CI1b: eierrettelsen kaller utboksen (bak JARVIS_CI_EXPERIENCE), så utboksfilene og komponenten core.event-transport er koblet: flettet inn på main (WIRE1a m.fl., 108 filer og 14 komponenter) gir det
 * 108 -> 106 filer og 14 -> 13 komponenter.
 */
const PINNED = {
  // WP-MCE2: tjenesten for EmpireGrant (6 filer og én komponent) er bygget uten kjørende sammensetning til del c: 106 -> 112 filer og 13 -> 14 komponenter (etter kjede 13).
  waivedFiles: 112,
  waivedFilesDigest: "09accdb1ab4b0fe6792e5f85bd3364a74c700554c9635b283ffc86160ec02a5f",
  components: 14,
  componentsDigest: "fb9a9c05cc865c5622686af23f9a8313981aeffd4297435fb9b88fc0331b6019"
};

const register = readConfig<UnwiredRegister>("unwired-waivers.json");
let operations = "";

beforeAll(() => {
  operations = operationalText();
});

describe("AC1: ukoblet produksjonskode (ekte kilder)", () => {
  it("ingen brudd: hver ukoblet fil har en gyldig waiver, ingen waiver er foreldet, og grafen er komplett", () => {
    const violations = unwiredViolations({
      view: repoView(), register, components: programComponents(), rules: { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() },
      referenced: (entry) => entryReferenced(operations, entry), webFiles: webFiles()
    });
    expect(violations).toEqual([]);
  });

  it("antall og fingeravtrykk er pinnet (ratchet: kan bare gå ned; en ny eller endret rad er en synlig endring her)", () => {
    const files = register.waivers.reduce((n, w) => n + w.files.length, 0);
    expect(files).toBe(PINNED.waivedFiles);
    expect(digestOf(unwiredDigestLines(register))).toBe(PINNED.waivedFilesDigest);
    expect(register.components.length).toBe(PINNED.components);
    expect(digestOf(componentDigestLines(register))).toBe(PINNED.componentsDigest);
  });

  it("grafen er ikke tom: den ser hele produksjonsflaten, operatørinngangene og kjente koblede filer", () => {
    const view = repoView();
    const { reached } = unwiredFiles(view);
    expect(view.files.length).toBeGreaterThan(1000);
    expect(reached.size).toBeGreaterThan(700);
    for (const wired of ["apps/api/src/server.ts", "modules/core/src/services/event-writer.ts", "modules/erasure/src/erasure-service.ts"]) expect(reached, wired).toContain(wired);
    for (const entry of EXPLICIT_RUNTIME_ENTRIES) expect(runtimeEntries(view), entry).toContain(entry);
    expect(runtimeEntries(view)).toContain("apps/api/src/org-admin-main.ts");
  });

  it("skanneren ser hver kildefil under src/ (ingen mappe eller filtype hoppes over), kontrollert mot en egen gjennomgang", () => {
    const expected: string[] = [];
    for (const group of ["apps", "modules", "packages"]) {
      for (const name of readdirSync(join(REPO_ROOT, group))) {
        const src = join(REPO_ROOT, group, name, "src");
        if (!existsSync(src) || (group === "modules" && name === "system")) continue;
        for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
          const rel = relative(REPO_ROOT, join(entry.parentPath, entry.name));
          if (entry.isFile() && !/(^|\/)(node_modules|dist)\//.test(rel) && /\.(?:ts|tsx|mts|mjs|js|cjs)$/.test(rel) && !/\.d\.(?:ts|mts|cts)$/.test(rel)) expected.push(rel);
        }
      }
    }
    expect(repoView().files).toEqual(expected.sort());
  });
});

// Det syntetiske repoet: stubber for alle faste innganger, én test-støtte-mappe og ellers bare det hvert rødbevis legger til.
const MAIN = "apps/api/src/main.ts";
const ORPHAN = "modules/zz/src/orphan.ts";
const FAKE = "modules/zz/src/testing/fake.ts";
const SUPPORT = ["modules/zz/src/testing/"];
const BARREL = "modules/zz/src/index.ts";
const ORPHAN_CODE = "export const zzOrphan = 1;\n";
const STUBS: Record<string, string> = Object.fromEntries([...EXPLICIT_RUNTIME_ENTRIES, ...TOOLING_ENTRIES].map((entry) => [entry, "console.log(1);\n"]));
const world = (files: Record<string, string> = {}, without: readonly string[] = []): RepoView =>
  syntheticView(Object.fromEntries(Object.entries({ ...STUBS, [FAKE]: "export const zzFake = 1;\n", ...files }).filter(([rel]) => !without.includes(rel))));
const main = (code: string): Record<string, string> => ({ [MAIN]: `${code}\n` });

const rows = (waivers: readonly UnwiredWaiver[] = [], components: readonly ComponentWaiver[] = []): UnwiredRegister => ({ schema_version: "1.0.0", waivers, components });
const fileRow = (change: Partial<UnwiredWaiver> = {}): UnwiredWaiver => ({ id: "zz", kind: "unwired", files: [ORPHAN], ...syntheticWaiver(), ...change });
const componentRow = (change: Partial<ComponentWaiver> = {}): ComponentWaiver => ({ id: "zz.part", ...syntheticWaiver(), ...change });
const run = (view: RepoView, extra: Partial<UnwiredInput> = {}): string[] =>
  unwiredViolations({ view, register: rows(), components: [], rules: SYNTHETIC_RULES, referenced: () => true, webFiles: [], testSupport: SUPPORT, ...extra });

describe("AC1: rødbevis: grafen", () => {
  it("et syntetisk repo har kun de gitte filene, og lister bare kildefiler under src/", () => {
    const view = syntheticView({ "modules/zz/src/a.mjs": "", "modules/zz/src/b.tsx": "", "modules/zz/src/c.d.ts": "", "modules/zz/src/d.md": "", "modules/system/src/e.ts": "", "modules/zz/test/f.ts": "" });
    expect(view.files).toEqual(["modules/zz/src/a.mjs", "modules/zz/src/b.tsx"]);
    expect(view.has("apps/api/src/main.ts")).toBe(false);
    expect(() => view.read("apps/api/src/main.ts")).toThrow("wiring_file_removed");
  });

  it("det syntetiske grunnrepoet er grønt, og en ny fil som ingen importerer feller vakten", () => {
    expect(run(world())).toEqual([]);
    expect(run(world({ [ORPHAN]: ORPHAN_CODE }))).toEqual([`unwired_without_waiver:${ORPHAN}`]);
    expect(run(world({ [ORPHAN]: ORPHAN_CODE, ...main('import { zzOrphan } from "../../../modules/zz/src/orphan.ts";\nvoid zzOrphan;') }))).toEqual([]);
    expect(run(world({ [ORPHAN]: "export type ZzOnly = string;\n" }))).toEqual([]);
  });

  it("en re-eksport fra en tønne kobler ikke; et navngitt import gjør bare den definerende filen nådd (symbolnivå)", () => {
    const files = { [ORPHAN]: ORPHAN_CODE, "modules/zz/src/used.ts": "export const zzUsed = 1;\n", [BARREL]: 'export * from "./orphan.ts";\nexport * from "./used.ts";\n' };
    expect(run(world({ ...files, ...main('import { zzUsed } from "../../../modules/zz/src/index.ts";\nvoid zzUsed;') }))).toEqual([`unwired_without_waiver:${ORPHAN}`]);
    expect(run(world({ ...files, ...main('import { zzUsed } from "../../../modules/zz/src/index.ts";\nimport { zzOrphan } from "../../../modules/zz/src/index.ts";\nvoid zzUsed;\nvoid zzOrphan;') }))).toEqual([]);
  });

  it("en inngang tas i sin helhet: export *, export * as og navngitt videre-eksport kobler målet", () => {
    expect(run(world({ "apps/api/src/zz-lib.ts": "export const zzLib = 1;\n", ...main('export * from "./zz-lib.ts";') }))).toEqual([]);
    const namespace = { "apps/api/src/zz-ns.ts": 'export { zzDeep } from "./zz-deep.ts";\n', "apps/api/src/zz-deep.ts": "export const zzDeep = 1;\n" };
    expect(run(world({ ...namespace, ...main('export * as zz from "./zz-ns.ts";') }))).toEqual([]);
  });

  it("dynamisk import(), new URL(..., import.meta.url) og sideeffekt-import kobler målfilen", () => {
    for (const code of ['void import("../../../modules/zz/src/orphan.ts");', 'void new URL("../../../modules/zz/src/orphan.ts", import.meta.url);', 'import "../../../modules/zz/src/orphan.ts";']) {
      expect(run(world({ [ORPHAN]: ORPHAN_CODE, ...main(code) })), code).toEqual([]);
    }
  });

  it("type-imports og type-re-eksporter kobler aldri; en blandet import kobler", () => {
    const types = "export type ZzT = string;\nexport const zzValue = 1;\n";
    const unwired = ["unwired_without_waiver:apps/api/src/zz-types.ts"];
    for (const code of ['import type { ZzT } from "./zz-types.ts";', 'import { type ZzT } from "./zz-types.ts";', 'export type { ZzT } from "./zz-types.ts";']) {
      expect(run(world({ "apps/api/src/zz-types.ts": types, ...main(code) })), code).toEqual(unwired);
    }
    expect(run(world({ "apps/api/src/zz-types.ts": types, ...main('import { type ZzT, zzValue } from "./zz-types.ts";\nvoid zzValue;') }))).toEqual([]);
  });

  it("en hel-import av en tønne (import *, import(), export * as) meldes: den ville koblet alt bak den", () => {
    const files = { [BARREL]: 'export * from "./used.ts";\n', "modules/zz/src/used.ts": "export const zzUsed = 1;\n" };
    const reported = [`barrel_whole_import:${MAIN}:${BARREL}`];
    for (const code of ['import * as zz from "../../../modules/zz/src/index.ts";\nvoid zz;', 'void import("../../../modules/zz/src/index.ts");', 'export * as zz from "../../../modules/zz/src/index.ts";']) {
      expect(run(world({ ...files, ...main(code) })), code).toEqual(reported);
    }
    expect(run(world({ ...files, ...main('import { zzUsed } from "../../../modules/zz/src/index.ts";\nvoid zzUsed;') }))).toEqual([]);
  });

  it("uoppløst import, ukjent navn og beregnet dynamisk import gjør grafen ufullstendig og feller vakten", () => {
    expect(run(world(main('import { x } from "./finnes-ikke.ts";\nvoid x;')))).toEqual([`graph:unresolved:${MAIN}:./finnes-ikke.ts`]);
    expect(run(world({ [ORPHAN]: ORPHAN_CODE, ...main('import { zzGone } from "../../../modules/zz/src/orphan.ts";\nvoid zzGone;') }))).toEqual([`graph:unresolved_name:${MAIN}:zzGone<-${ORPHAN}`]);
    expect(run(world(main('void import(process.env["ZZ"] as string);')))).toEqual([`graph:computed_import:${MAIN}:process.env["ZZ"] as string`]);
  });

  it("en kjørende inngang får ikke nå test-støtte, og en ukjent test-støtte-mappe er foreldet", () => {
    expect(run(world(main('import "../../../modules/zz/src/testing/fake.ts";')))).toEqual([`test_support_reached:${FAKE}`]);
    expect(run(world(), { testSupport: [...SUPPORT, "modules/finnes-ikke/"] })).toEqual(["test_support_stale:modules/finnes-ikke/"]);
  });

  it("verktøy-innganger gjør ikke koden koblet, og en manglende inngang (kjørende eller verktøy) meldes", () => {
    const tool = TOOLING_ENTRIES[0] as string;
    expect(run(world({ [tool]: 'import "../../../modules/zz/src/orphan.ts";\n', [ORPHAN]: ORPHAN_CODE }))).toEqual([`unwired_without_waiver:${ORPHAN}`]);
    for (const entry of [EXPLICIT_RUNTIME_ENTRIES[1] as string, tool]) expect(run(world({}, [entry])), entry).toEqual([`entry_missing:${entry}`]);
  });
});

describe("AC1: rødbevis: operatørinnganger og nettsider", () => {
  it("en ny operatør-CLI uten spor i driften feller vakten", () => {
    const cli = "apps/api/src/zz-orphan-main.ts";
    const view = world({ [cli]: "console.log(1);\n" });
    expect(run(view, { referenced: (entry) => entryReferenced("node apps/api/src/main.ts", entry) || entry !== cli })).toEqual([`entry_unreferenced:${cli}`]);
    expect(run(view)).toEqual([]);
  });

  it("navnet må stå som egen sti eller fil, ikke som del av et lengre navn", () => {
    const cli = "apps/api/src/export-main.ts";
    for (const text of ["node apps/api/src/export-main.ts", "command: [\"export-main.ts\"]", "(export-main.ts)", "./export-main.ts --flag"]) expect(entryReferenced(text, cli), text).toBe(true);
    for (const text of ["node apps/api/src/sanitized-export-main.ts", "x_export-main.ts", "old.export-main.ts", "export-main.tsx", "export-main.ts-backup"]) expect(entryReferenced(text, cli), text).toBe(false);
    // Bare filnavnet holder kun for `*-main.ts`; `main.ts` og andre innganger må stå med full sti.
    for (const entry of ["apps/api/src/main.ts", "modules/watchdog/scripts/reapply-erasures.ts"]) expect(entryReferenced(`node ${entry.slice(entry.lastIndexOf("/") + 1)}`, entry), entry).toBe(false);
  });

  it("en nettside er nådd når kjørende api-kode peker på den, eller en nådd side lenker til den: sider som bare lenker hverandre, delstrenger og kommentarer teller ikke", () => {
    const pages: Record<string, string> = {
      "apps/web/dashboard.html": '<a href="child.html">barn</a>', "apps/web/child.html": '<a href="grand.html">barnebarn</a> <a href="dashboard.html">tilbake</a>', "apps/web/grand.html": "", "apps/web/board.html": "",
      "apps/web/pair-a.html": '<a href="pair-b.html">b</a>',
      "apps/web/pair-b.html": '<a href="pair-a.html">a</a>', "apps/web/comment.html": "", "apps/web/dead.html": ""
    };
    const view = world({
      ...pages,
      "modules/zz/src/pages.ts": 'export const zzPage = "../../web/dead.html";\n',
      ...main('import "../../../modules/zz/src/pages.ts";\n// apps/web/comment.html\nvoid new URL("../../web/dashboard.html", import.meta.url);')
    });
    expect(run(view, { webFiles: Object.keys(pages) })).toEqual(["web_unreferenced:apps/web/board.html", "web_unreferenced:apps/web/pair-a.html", "web_unreferenced:apps/web/pair-b.html", "web_unreferenced:apps/web/comment.html", "web_unreferenced:apps/web/dead.html"]);
  });

  it("driftsteksten er infra, ops uten testmapper og runbookene, ikke resten av docs", () => {
    const root = mkdtempSync(join(tmpdir(), "crit1-"));
    const files = { "infra/compose.yml": "INFRA-MARK", "ops/run.sh": "OPS-MARK", "ops/test/x.ts": "TEST-MARK", "docs/runbooks/r.md": "RUNBOOK-MARK", "docs/other.md": "OTHER-MARK" };
    try {
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(join(root, dirname(rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      const text = operationalText(root);
      for (const mark of ["INFRA-MARK", "OPS-MARK", "RUNBOOK-MARK"]) expect(text).toContain(mark);
      for (const mark of ["TEST-MARK", "OTHER-MARK"]) expect(text).not.toContain(mark);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("AC1: rødbevis: waivere og komponenter", () => {
  const orphaned = (): RepoView => world({ [ORPHAN]: ORPHAN_CODE });

  it("en gyldig waiver dekker den ukoblede filen, og blir foreldet når filen kobles", () => {
    expect(run(orphaned(), { register: rows([fileRow()]) })).toEqual([]);
    const wired = world({ [ORPHAN]: ORPHAN_CODE, ...main('import "../../../modules/zz/src/orphan.ts";') });
    expect(run(wired, { register: rows([fileRow()]) })).toEqual([`waiver_stale_wired:zz:${ORPHAN}`]);
  });

  it("uekte rader feller: utløpt, ukjent eier, kort begrunnelse, ugyldig eller for fjern dato, ukjent type", () => {
    const violations = (change: Partial<UnwiredWaiver>): string[] => run(orphaned(), { register: rows([fileRow(change)]) });
    expect(violations({ expires: "2026-06-15" })).toEqual([]);
    expect(violations({ expires: "2026-06-14" })).toEqual(["waiver_expired:zz:2026-06-14"]);
    expect(violations({ owner_wp: "WP-FINNES-IKKE" })).toEqual(["waiver_owner_unknown:zz:WP-FINNES-IKKE"]);
    expect(violations({ reason: "kort" })).toEqual(["waiver_reason_short:zz"]);
    expect(violations({ expires: "2026-02-30" })).toEqual(["waiver_bad_date:zz:2026-02-30"]);
    expect(violations({ expires: "2099-01-01" })).toEqual(["waiver_horizon:zz:2099-01-01"]);
    expect(violations({ kind: "annet" as never })).toEqual(["waiver_bad_kind:zz:annet"]);
  });

  it("uekte filrader feller: ukjent fil, dobbel id og fil, tom rad, test-støtte, uten kjørende kode og feil type", () => {
    const view = world({ [ORPHAN]: ORPHAN_CODE, "modules/zz/src/types.ts": "export type ZzT = string;\n" });
    const violations = (...waivers: UnwiredWaiver[]): string[] => run(view, { register: rows(waivers) });
    expect(violations(fileRow({ files: ["modules/zz/src/finnes-ikke.ts"] }))).toEqual(["waiver_unknown_file:zz:modules/zz/src/finnes-ikke.ts", `unwired_without_waiver:${ORPHAN}`]);
    expect(violations(fileRow(), fileRow({ id: "zz2" }))).toEqual([`waiver_duplicate_file:${ORPHAN}`]);
    expect(violations(fileRow(), fileRow({ files: ["modules/zz/src/finnes-ikke.ts"] }))).toEqual(["waiver_duplicate_id:zz", "waiver_unknown_file:zz:modules/zz/src/finnes-ikke.ts"]);
    expect(violations(fileRow(), fileRow({ id: "tom", files: [] }))).toEqual(["waiver_empty:tom"]);
    expect(violations(fileRow(), fileRow({ id: "zz2", files: [FAKE] }))).toEqual([`waiver_on_test_support:zz2:${FAKE}`]);
    expect(violations(fileRow(), fileRow({ id: "zz2", files: ["modules/zz/src/types.ts"] }))).toEqual(["waiver_no_runtime_code:zz2:modules/zz/src/types.ts"]);
    expect(violations(fileRow({ kind: "tooling" }))).toEqual([`waiver_not_tooling:zz:${ORPHAN}`]);
    expect(violations(fileRow({ kind: "frozen" }))).toEqual([`waiver_not_frozen:zz:${ORPHAN}`]);
  });

  it("tooling- og frozen-waivere godtas der de hører hjemme", () => {
    const tool = TOOLING_ENTRIES[0] as string;
    const tooled = world({ [tool]: 'import "../../../modules/zz/src/orphan.ts";\n', [ORPHAN]: ORPHAN_CODE });
    expect(run(tooled, { register: rows([fileRow({ kind: "tooling" })]) })).toEqual([]);
    const frozen = "modules/self-modification/src/zz.ts";
    expect(run(world({ [frozen]: ORPHAN_CODE }), { register: rows([fileRow({ kind: "frozen", files: [frozen] })]) })).toEqual([]);
  });

  it("skjemaversjonen må være kjent", () => {
    expect(run(world(), { register: { ...rows(), schema_version: "9" } })).toEqual(["schema_version:9"]);
  });

  it("en built_unwired-komponent uten rad, en foreldet, dobbel eller utløpt komponentrad feller", () => {
    const built = [{ id: "zz.part", runtime_state: "built_unwired" }];
    expect(run(world(), { components: built })).toEqual(["component_without_waiver:zz.part"]);
    expect(run(world(), { components: built, register: rows([], [componentRow()]) })).toEqual([]);
    expect(run(world(), { components: [{ id: "zz.part", runtime_state: "active" }], register: rows([], [componentRow()]) })).toEqual(["component_waiver_stale:zz.part"]);
    expect(run(world(), { components: built, register: rows([], [componentRow(), componentRow()]) })).toEqual(["waiver_duplicate_id:zz.part"]);
    expect(run(world(), { components: built, register: rows([], [componentRow({ expires: "2026-01-01" })]) })).toEqual(["waiver_expired:zz.part:2026-01-01"]);
  });

  it("pinnen biter: en forlenget, flyttet eller omdøpt rad gir et annet fingeravtrykk", () => {
    const base = digestOf(unwiredDigestLines(rows([fileRow()])));
    for (const change of [{ expires: "2027-01-01" }, { files: [BARREL] }, { kind: "tooling" as const }, { owner_wp: "UNASSIGNED" }]) {
      expect(digestOf(unwiredDigestLines(rows([fileRow(change)]))), JSON.stringify(change)).not.toBe(base);
    }
    expect(digestOf(componentDigestLines(rows([], [componentRow({ expires: "2027-01-01" })])))).not.toBe(digestOf(componentDigestLines(rows([], [componentRow()]))));
  });
});
