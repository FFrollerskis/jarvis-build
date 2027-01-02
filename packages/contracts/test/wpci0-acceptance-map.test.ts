import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseEvidenceFacts } from "../src/program/evidence-header.ts";
import { loadProgramData, makeFileReader } from "../src/program/fs-loader.ts";
import { normalizeLineEndings, sha256Hex } from "../src/program/hash.ts";
import { ACCEPTANCE_MAP_PATH, ACCEPTANCE_PROBLEM_CODES, APPC_COUNT, COMPLETED_OWNER_WPS, DOD_COUNT, acceptanceProblems, commandMentionsTest, evidenceCommand, hasTestCalls, isKnownWp, type AcceptanceContext } from "./wpci0-acceptance-lib.ts";

/**
 * WP-CI0 K8: VAKTEN FOR AKSEPTANSEKARTET (`config/learning/acceptance-map.json`: én rad pr DoD-rad og pr App C-rad i læringsplanen, alt OPEN til en eier-WP leverer og en evidensfil er registrert). Vakten har to ledd: (1) SELVTESTER mot
 * syntetiske kart som beviser at hver regel feller akkurat sitt brudd (ellers er «ingen funn» sant også med en ødelagt regel), og (2) en kjøring mot det VIRKELIGE kartet og de virkelige porte-, skjerv- og evidensdataene. Reglene: antallet er pinnet
 * (22 + 15), hver rad har en kjent eier-WP og en eksisterende port, `test_ref` peker på en eksisterende testfil, og en PASS krever PGA-evidens (skjema, fil, hash, svakheter, bundne fingeravtrykk, foreldelse).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
type Json = Record<string, unknown>;
interface MapJson {
  schema_version: unknown;
  rows: Json[];
}

const pad = (n: number): string => String(n).padStart(2, "0");
const DOD_IDS = Array.from({ length: DOD_COUNT }, (_, i) => `DOD-${pad(i + 1)}`);
const APPC_IDS = Array.from({ length: APPC_COUNT }, (_, i) => `APPC-${pad(i + 1)}`);
const GATE_SET = Array.from({ length: 17 }, (_, i) => `G${pad(i + 1)}`);
const OWNERS = ["WP-CI1a", "WP-CI2", "WP-DX3", "WP-EV8", "WP-JX3a", "WP-PG2", "WP-CC", "WP-OR1", "WP-FT"];
const GATES = ["G02", "G03", "G04", "G06", "G09", "G10", "G12", "G15", "G17"];
const FP = `sha256:${"b".repeat(64)}`;
const GIT = "a".repeat(40);
const EVIDENCE_PATH = "docs/evidence/2026-12-01-syntetisk.md";
const TEST_PATH = "packages/contracts/test/syntetisk-vakt.test.ts";

const TEST_COMMAND = `pnpm exec vitest run ${TEST_PATH}`;

/** Evidensfilens faste topptekst slik `record-evidence.mjs` skriver den; hver parameter svekker teksten på nøyaktig én måte. Standardkommandoen kjører radens testfil. */
function evidenceText(opts: { exit?: string; dirty?: boolean; withTime?: boolean; git?: string; command?: string } = {}): string {
  const lines = ["# Evidens", ""];
  if (opts.withTime !== false) lines.push("- **Tidspunkt (UTC):** 2026-12-01T10:00:00Z");
  lines.push(`- **Git:** \`${opts.git ?? GIT}\`${opts.dirty === true ? " (ucommittede endringer)" : ""}`);
  lines.push(`- **Exit:** ${opts.exit ?? "0"}`, `- **Kommando:** ${opts.command ?? `\`${TEST_COMMAND}\``}`, "", "## Utdata", "ok");
  return lines.join("\n");
}

function evidenceRef(text: string = evidenceText(), over: Json = {}): Json {
  return {
    path: EVIDENCE_PATH,
    sha256: sha256Hex(normalizeLineEndings(text)),
    git_sha: GIT,
    recorded_at: "2026-12-01T10:00:00.000Z",
    verified_at: "2026-12-01T10:00:00.000Z",
    verified_at_source: "evidence_header",
    contract_fingerprints: { "ci.contracts": FP },
    ...over
  };
}

function baseRow(id: string, n: number): Json {
  return {
    id,
    label_no: `Etikett ${n}`,
    kind: id.startsWith("DOD") ? "dod" : "appc",
    owner_wp: OWNERS[n % OWNERS.length],
    co_wps: [],
    gate: GATES[n % GATES.length],
    test_ref: null,
    status: "OPEN",
    evidence_ref: null,
    note_no: null
  };
}

const baseMap = (): MapJson => ({ schema_version: "1.0.0", rows: [...DOD_IDS, ...APPC_IDS].map((id, i) => baseRow(id, i)) });
function mutated(fn: (m: MapJson) => void): MapJson {
  const m = baseMap();
  fn(m);
  return m;
}
const row = (m: MapJson, id: string): Json => {
  const r = m.rows.find((x) => x.id === id);
  if (r === undefined) throw new Error(`rad mangler i selvtest-kartet: ${id}`);
  return r;
};

interface Synth {
  files?: Record<string, string>;
  fingerprints?: Record<string, string | null>;
  gates?: string[];
  /** undefined = standard (CI1a og CI2 har planlagt arbeid), null = ingen indeksopplysning. */
  pending?: string[] | null;
}
function ctxOf(s: Synth = {}): AcceptanceContext {
  const files: Record<string, string> = { [TEST_PATH]: "it('x', () => {});\n", [EVIDENCE_PATH]: evidenceText(), ...(s.files ?? {}) };
  const fingerprints: Record<string, string | null> = s.fingerprints ?? { "ci.contracts": FP };
  const has = (p: string): boolean => Object.hasOwn(files, p);
  return {
    gate_ids: new Set(s.gates ?? GATE_SET),
    path_exists: (p) => has(p),
    test_text: (p) => (has(p) ? (files[p] as string) : null),
    evidence_sha256: (p) => (has(p) ? sha256Hex(normalizeLineEndings(files[p] as string)) : null),
    evidence_facts: (p) => (has(p) ? parseEvidenceFacts(files[p] as string) : null),
    evidence_command: (p) => (has(p) ? evidenceCommand(files[p] as string) : null),
    component_fingerprint: (id) => (Object.hasOwn(fingerprints, id) ? (fingerprints[id] as string | null) : undefined),
    pending_wps: s.pending === null ? null : new Set(s.pending ?? ["WP-CI1a", "WP-CI2"])
  };
}

/** De distinkte problemkodene, sortert: ett brudd skal gi NØYAKTIG den ene koden (ingen støy, ingen manglende). */
const codes = (raw: unknown, ctx: AcceptanceContext = ctxOf()): string[] => [...new Set(acceptanceProblems(raw, ctx).map((p) => p.code))].sort();

describe("K8 selvtest: grunnkartet er gyldig, og antall og id-er er pinnet", () => {
  it("et gyldig kart med 22 DoD-rader og 15 App C-rader gir ingen funn", () => {
    expect(codes(baseMap())).toEqual([]);
    expect(DOD_COUNT).toBe(22);
    expect(APPC_COUNT).toBe(15);
  });

  it("en manglende rad, en ekstra rad, en duplikat og en ukjent id feller hver sin regel", () => {
    expect(codes(mutated((m) => { m.rows = m.rows.filter((r) => r.id !== "DOD-22"); }))).toEqual(["count", "id_missing"]);
    expect(codes(mutated((m) => { m.rows = m.rows.filter((r) => r.id !== "APPC-15"); }))).toEqual(["count", "id_missing"]);
    expect(codes(mutated((m) => { m.rows.push({ ...baseRow("DOD-23", 99), label_no: "Ekstra rad" }); }))).toEqual(["count", "id_unexpected"]);
    expect(codes(mutated((m) => { m.rows.push({ ...baseRow("APPC-16", 98), label_no: "Ekstra App C" }); }))).toEqual(["count", "id_unexpected"]);
    expect(codes(mutated((m) => { row(m, "DOD-04").id = "DOD-03"; }))).toEqual(["id_duplicate", "id_missing"]);
    expect(codes(mutated((m) => { m.rows.push({ ...row(m, "DOD-05"), label_no: "Annen etikett" }); }))).toEqual(["count", "id_duplicate"]);
  });

  it("raderekkefølgen er pinnet (DOD-01..22 deretter APPC-01..15): to byttede rader gir order og ellers ingenting", () => {
    expect(codes(mutated((m) => { const a = m.rows[2] as Json; m.rows[2] = m.rows[3] as Json; m.rows[3] = a; }))).toEqual(["order"]);
    expect(codes(mutated((m) => { m.rows.reverse(); }))).toEqual(["order"]);
  });

  it("id-prefikset må stemme med kind", () => {
    expect(codes(mutated((m) => { row(m, "DOD-01").kind = "appc"; }))).toEqual(["kind_mismatch"]);
    expect(codes(mutated((m) => { row(m, "APPC-01").kind = "dod"; }))).toEqual(["kind_mismatch"]);
  });

  it("skjemaet er strengt: ukjent felt, manglende felt, feil versjon, ukjent status og feil formater gir schema", () => {
    expect(codes(mutated((m) => { row(m, "DOD-01").ekstra = 1; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { delete row(m, "DOD-01").label_no; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { delete row(m, "DOD-01").evidence_ref; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { m.schema_version = "2.0.0"; }))).toEqual(["schema"]);
    expect(codes({ ...baseMap(), ekstra: true })).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").status = "DONE"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").status = "pass"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").gate = "G9"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").gate = "G09 "; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").id = "DOD-1"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").test_ref = "../utenfor.test.ts"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").test_ref = "/etc/passwd"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-01").co_wps = "WP-CI2"; }))).toEqual(["schema"]);
  });

  it("problemkodene er pinnet (32) uten duplikater", () => {
    expect([...ACCEPTANCE_PROBLEM_CODES]).toEqual([
      "schema", "count", "id_duplicate", "id_unexpected", "id_missing", "order", "kind_mismatch", "label_bad", "label_duplicate", "note_bad", "owner_missing", "owner_unknown", "owner_not_in_index", "co_unknown", "co_duplicate", "co_includes_owner",
      "gate_unknown", "test_ref_missing", "test_ref_not_a_test", "open_with_evidence", "pass_without_evidence", "pass_without_test_ref", "owner_wp_completed", "fail_without_note", "evidence_file_missing", "evidence_hash_mismatch", "evidence_weak",
      "evidence_git_mismatch", "evidence_command_unrelated", "evidence_unbound", "evidence_component_unknown", "evidence_stale"
    ]);
    expect(new Set(ACCEPTANCE_PROBLEM_CODES).size).toBe(ACCEPTANCE_PROBLEM_CODES.length);
    expect(ACCEPTANCE_PROBLEM_CODES).toHaveLength(32);
  });

  it("kaster aldri på søppel: alt som ikke er et kart gir nøyaktig schema", () => {
    const garbage: unknown[] = [null, undefined, 5, "x", [], {}, { rows: 5 }, { schema_version: "1.0.0", rows: [null] }, { schema_version: "1.0.0", rows: [[]] }, { schema_version: "1.0.0", rows: "x" }, Object.create(null)];
    for (const [i, g] of garbage.entries()) expect(codes(g), `søppel nr ${i}`).toEqual(["schema"]);
    expect(() => acceptanceProblems({ get rows(): unknown { throw new Error("boom"); } }, ctxOf())).not.toThrow();
  });
});

describe("K8 selvtest: eier-WP (kjent, ikke tom) og porter", () => {
  it("ingen rad uten eier: tom eier gir owner_missing", () => {
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = ""; }))).toEqual(["owner_missing"]);
  });

  it("en eier som ikke er et kjent WP-id gir owner_unknown (skrivefeil, feil bokstavform, ukjent familie, for høyt nummer)", () => {
    for (const bad of ["WP-ZZ9", "wp-ci1a", "WP-CI1A", "WP-CI12", "WP-CI1c", "WP-EV24", "WP-JX9", "WP-DX6", "WP-PG4", "WP-OR2", "CI1a", "WP-CI1a ", " WP-CI1a"]) {
      expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = bad; })), bad).toEqual(["owner_unknown"]);
    }
  });

  it("vokabularet for WP-id-er: kjente familier godtas, alt annet avvises", () => {
    const known = ["WP-CI0", "WP-CI1a", "WP-CI1b", "WP-CI2", "WP-CI9", "WP-CI10", "WP-CI11a", "WP-CI11b", "WP-DX0", "WP-DX1", "WP-DX1a", "WP-DX5", "WP-PG0", "WP-PG3", "WP-PGA", "WP-EV0", "WP-EV0b", "WP-EV1", "WP-EV8", "WP-EV17", "WP-EV18", "WP-EV18a", "WP-EV18c", "WP-EV19", "WP-EV23", "WP-EVH", "WP-EVD", "WP-JX0", "WP-JX1a", "WP-JX3a", "WP-JX5c", "WP-JX8", "WP-CC", "WP-FT", "WP-OR1"];
    for (const id of known) expect(isKnownWp(id), id).toBe(true);
    const unknown = ["", "WP-", "WP-CI", "WP-CI11", "WP-CI12", "WP-CI1c", "WP-DX6", "WP-PG4", "WP-EV0a", "WP-EV24", "WP-EV18d", "WP-JX1", "WP-JX9", "WP-OR2", "WP-XX1", "WP-CI1a\n", "WP-ci1a", "wp-CI1a"];
    for (const id of unknown) expect(isKnownWp(id), JSON.stringify(id)).toBe(false);
    for (const v of [null, undefined, 1, {}, [], true]) expect(isKnownWp(v)).toBe(false);
  });

  it("medeiere: ukjent, duplikat og eieren selv feller hver sin regel", () => {
    expect(codes(mutated((m) => { row(m, "DOD-07").co_wps = ["WP-CI9", "WP-FINNES-IKKE"]; }))).toEqual(["co_unknown"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").co_wps = ["WP-CI9", "WP-CI9"]; }))).toEqual(["co_duplicate"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").co_wps = [row(m, "DOD-07").owner_wp]; }))).toEqual(["co_includes_owner"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").co_wps = ["WP-CI9", "WP-CI10"]; }))).toEqual([]);
  });

  it("en CI-eier må ha planlagt arbeid i programindeksen (pending_work), ellers owner_not_in_index; WP-CI0 er levert og har ikke pending_work (egen regel under); uten indeksopplysning hoppes regelen over", () => {
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI9"; }))).toEqual(["owner_not_in_index"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI9"; }), ctxOf({ pending: ["WP-CI1a", "WP-CI2", "WP-CI9"] }))).toEqual([]);
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI9"; }), ctxOf({ pending: null }))).toEqual([]);
    // En eier i en annen plans familie kreves ikke i indeksen (kun CI-eiere har skjerver med pending_work).
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-DX3"; }))).toEqual([]);
  });

  it("L4: en rad som ikke er PASS kan ikke eies av en LEVERT WP (WP-CI0, WP-PGA): owner_wp_completed; medeier er lov; en PASS-rad eid av en levert WP er lov; en ventende eier er lov", () => {
    expect([...COMPLETED_OWNER_WPS].sort()).toEqual(["WP-CI0", "WP-PGA"]);
    for (const done of COMPLETED_OWNER_WPS) {
      expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = done; })), done).toEqual(["owner_wp_completed"]);
      expect(codes(mutated((m) => { Object.assign(row(m, "DOD-07"), { owner_wp: done, status: "FAIL", note_no: "Vakten feilet." }); })), `${done} FAIL`).toEqual(["owner_wp_completed"]);
      expect(codes(mutated((m) => { row(m, "DOD-07").co_wps = [done]; })), `${done} som medeier`).toEqual([]);
      expect(codes(mutated((m) => { Object.assign(row(m, "DOD-07"), { owner_wp: done, status: "PASS", evidence_ref: evidenceRef(), test_ref: TEST_PATH }); })), `${done} PASS`).toEqual([]);
    }
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI1a"; }))).toEqual([]);
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-JX3a"; }))).toEqual([]);
    // Meldingen navngir raden og eieren, aldri fritekst fra kartet.
    const found = acceptanceProblems(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI0"; }), ctxOf()).find((p) => p.code === "owner_wp_completed");
    expect(found?.row).toBe("DOD-07");
    expect(found?.message).toContain("WP-CI0");
  });

  it("porten må finnes i config/program/gates: en port som ikke finnes, eller fjernes fra settet, gir gate_unknown", () => {
    expect(codes(mutated((m) => { row(m, "DOD-07").gate = "G18"; }))).toEqual(["gate_unknown"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").gate = "G00"; }))).toEqual(["gate_unknown"]);
    const without = GATE_SET.filter((g) => g !== "G09");
    expect(codes(baseMap(), ctxOf({ gates: without }))).toEqual(["gate_unknown"]);
  });
});

describe("K8 selvtest: test_ref (null til eier-WP leverer; når satt MÅ filen finnes og være en test)", () => {
  const withTest = (path: string | null, files?: Record<string, string>): [MapJson, AcceptanceContext] => [mutated((m) => { row(m, "DOD-07").test_ref = path; }), ctxOf(files === undefined ? {} : { files })];

  it("en eksisterende testfil og null godtas", () => {
    expect(codes(...withTest(TEST_PATH))).toEqual([]);
    expect(codes(...withTest(null))).toEqual([]);
  });

  it("en fil som ikke finnes gir test_ref_missing", () => {
    expect(codes(...withTest("packages/contracts/test/finnes-ikke.test.ts"))).toEqual(["test_ref_missing"]);
  });

  it("en fil som finnes, men ikke er en testfil (feil sted, feil navn, eller uten test()/it()-kall), gir test_ref_not_a_test", () => {
    expect(codes(...withTest("packages/contracts/src/index.ts", { "packages/contracts/src/index.ts": "it('x', () => {});" }))).toEqual(["test_ref_not_a_test"]);
    expect(codes(...withTest("packages/contracts/test/hjelper.ts", { "packages/contracts/test/hjelper.ts": "it('x', () => {});" }))).toEqual(["test_ref_not_a_test"]);
    expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: "export const x = 1;\n" }))).toEqual(["test_ref_not_a_test"]);
    expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: "// it('x') står bare i en kommentar\n" }))).toEqual(["test_ref_not_a_test"]);
    expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: "const s = \"it('x', () => {})\";\n" }))).toEqual(["test_ref_not_a_test"]);
  });

  // Fiks-runde 1 (L4): en test_ref må være en LEVENDE testfil. `it.skip`, `it.todo`, `it.only`, `describe.skip` og død kode (aldri registrert) regnes ikke.
  const LIVE: Array<[string, string]> = [
    ["it på toppnivå", "it('a', () => {});"],
    ["test på toppnivå", "test('a', () => {});"],
    ["describe + it", "describe('a', () => { it('b', () => {}); });"],
    ["nøstet describe", "describe('a', () => { describe('b', () => { it('c', () => {}); }); });"],
    ["describe.each + it", "describe.each([1, 2])('a %s', () => { it('b', () => {}); });"],
    ["suite + test", "suite('a', () => { test('b', () => {}); });"],
    ["test.each", "test.each([1])('a %s', () => {});"],
    ["it.each", "it.each([[1]])('a %s', () => {});"],
    ["it.concurrent", "it.concurrent('a', async () => {});"],
    ["describe.sequential + it", "describe.sequential('a', () => { it('b', () => {}); });"],
    ["løkke på toppnivå", "for (const n of [1, 2]) { it(`a ${n}`, () => {}); }"],
    ["løkke uten blokk", "for (const n of [1]) it('a', () => {});"],
    ["løkke i describe", "describe('a', () => { for (const n of [1]) { it('b', () => {}); } });"],
    ["klassisk for-løkke", "for (let i = 0; i < 2; i += 1) { it(`a ${i}`, () => {}); }"],
    ["for-in-løkke", "for (const k in { a: 1 }) { it(`a ${k}`, () => {}); }"],
    ["nøstede løkker i describe", "describe('a', () => { for (const x of [1]) for (const y of [2]) { it(`b ${x}${y}`, () => {}); } });"],
    ["uttrykkskropp", "describe('a', () => it('b', () => {}));"],
    ["async-tilbakekalling", "describe('a', async () => { it('b', () => {}); });"],
    ["function-uttrykk", "describe('a', function () { it('b', () => {}); });"],
    ["ett levende kall ved siden av en ubrukt hjelper", "function helper() { it('x', () => {}); }\nit('y', () => {});"],
    ["TypeScript-syntaks", "describe('a', () => { it('b', () => { const x = 1 as number; expect(x).toBe(1); }); });"]
  ];
  const DEAD: Array<[string, string]> = [
    ["it.skip", "it.skip('a', () => {});"],
    ["it.todo", "it.todo('a');"],
    ["it.only", "it.only('a', () => {});"],
    ["test.skip", "test.skip('a', () => {});"],
    ["xit", "xit('a', () => {});"],
    ["describe.skip + it", "describe.skip('a', () => { it('b', () => {}); });"],
    ["it.skipIf", "it.skipIf(true)('a', () => {});"],
    ["it.runIf", "it.runIf(false)('a', () => {});"],
    ["it.fails", "it.fails('a', () => {});"],
    ["beregnet tilgang", "it['skip']('a', () => {});"],
    ["if (false)", "if (false) { it('a', () => {}); }"],
    ["if (betingelse)", "if (process.env.CI) { it('a', () => {}); }"],
    ["ubrukt funksjon", "function never() { it('a', () => {}); }"],
    ["ubrukt pilfunksjon", "const never = () => { it('a', () => {}); };"],
    ["betinget uttrykk", "process.env.CI && it('a', () => {});"],
    ["ternary", "true ? it('a', () => {}) : undefined;"],
    ["try", "try { it('a', () => {}); } catch {}"],
    ["while-løkke", "while (false) { it('a', () => {}); }"],
    ["løkke i død kode (uten blokk)", "if (false) for (const n of [1]) it('a', () => {});"],
    ["løkke i død kode (med blokk)", "if (false) { for (const n of [1]) { it('a', () => {}); } }"],
    ["løkke i en ubrukt funksjon", "function never() { for (const n of [1]) { it('a', () => {}); } }"],
    ["klassisk løkke i død kode", "if (false) { for (let i = 0; i < 1; i += 1) { it('a', () => {}); } }"],
    ["it i løkkehodet", "for (it('a', () => {}); false;) {}"],
    ["describe i løkkehodet", "for (describe('a', () => { it('b', () => {}); }); false;) {}"],
    ["describe i en betingelse", "if (false) describe('a', () => { it('b', () => {}); });"],
    ["describe i et uttrykk", "process.env.CI && describe('a', () => { it('b', () => {}); });"],
    ["it i en vanlig funksjonstilbakekalling", "[1].forEach(() => { it('a', () => {}); });"],
    ["it i en ubrukt pilfunksjon med uttrykkskropp", "const x = () => it('a', () => {}); void x;"],
    ["tilordnet", "const t = it('a', () => {}); void t;"],
    ["return", "function f() { return it('a', () => {}); }"],
    ["et levende kall pluss en skip", "it('a', () => {});\nit.skip('b', () => {});"],
    ["et levende kall pluss describe.skip", "describe.skip('x', () => {});\nit('a', () => {});"],
    ["et levende kall pluss en todo", "it('a', () => {});\nit.todo('b');"],
    ["kun kommentar", "// it('a', () => {})"],
    ["kun streng", "const s = \"it('a', () => {})\";"],
    ["tom fil", ""]
  ];

  it("L4: levende registreringer (toppnivå, describe/suite-tilbakekalling, løkke, each) godtas som testfil", () => {
    for (const [label, text] of LIVE) {
      expect(hasTestCalls(text), label).toBe(true);
      expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: `${text}\n` })), label).toEqual([]);
    }
  });

  it("L4: it.skip, it.todo, it.only, describe.skip, x-varianter, betingede og døde registreringer er IKKE en testfil (test_ref_not_a_test), og en skip hvor som helst i filen diskvalifiserer den", () => {
    for (const [label, text] of DEAD) {
      expect(hasTestCalls(text), label).toBe(false);
      expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: `${text}\n` })), label).toEqual(["test_ref_not_a_test"]);
    }
  });
});

describe("K8 selvtest: status og evidens (ingen PASS uten PGA-evidens)", () => {
  const withEvidence = (status: string, ref: unknown, over: Json = {}): MapJson => mutated((m) => { Object.assign(row(m, "DOD-07"), { status, evidence_ref: ref, test_ref: TEST_PATH, ...over }); });

  it("OPEN uten evidens er standard; OPEN MED evidens gir open_with_evidence (en foreldet PASS skal ikke bli hengende som OPEN)", () => {
    expect(codes(baseMap())).toEqual([]);
    expect(codes(withEvidence("OPEN", evidenceRef()))).toEqual(["open_with_evidence"]);
  });

  it("PASS uten evidens gir pass_without_evidence", () => {
    expect(codes(withEvidence("PASS", null))).toEqual(["pass_without_evidence"]);
  });

  it("PASS med sterk, bundet og fersk evidens godtas", () => {
    expect(codes(withEvidence("PASS", evidenceRef()))).toEqual([]);
  });

  it("evidensen må følge PGA-skjemaet (sti under docs/evidence, hash, SHA, tidspunkt): brudd gir schema", () => {
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { path: "docs/annet/evidens.md" })))).toEqual(["schema"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { sha256: "xyz" })))).toEqual(["schema"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { git_sha: "abc" })))).toEqual(["schema"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { verified_at: "2026-12-02T10:00:00.000Z" })))).toEqual(["schema"]);
    expect(codes(withEvidence("PASS", { ...evidenceRef(), ekstra: 1 }))).toEqual(["schema"]);
    expect(codes(withEvidence("PASS", "docs/evidence/2026-12-01-syntetisk.md"))).toEqual(["schema"]);
  });

  it("evidensfilen må finnes og hashen må stemme (ellers er PASS ikke gjenverifiserbar)", () => {
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { path: "docs/evidence/2026-12-01-mangler.md" })))).toEqual(["evidence_file_missing"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { sha256: "0".repeat(64) })))).toEqual(["evidence_hash_mismatch"]);
    // Filen er endret etter registreringen: samme sti, ny tekst.
    expect(codes(withEvidence("PASS", evidenceRef()), ctxOf({ files: { [EVIDENCE_PATH]: `${evidenceText()}\nendret etterpå` } }))).toEqual(["evidence_hash_mismatch"]);
  });

  it("svak evidens (arbeidstre med ucommittede endringer, exit ≠ 0, ingen tidsangivelse, innlimt utdata) gir evidence_weak, selv når hashen stemmer", () => {
    const weak: Array<[string, string]> = [
      ["ucommittede endringer", evidenceText({ dirty: true })],
      ["exit 1", evidenceText({ exit: "1" })],
      ["drept av tidsavbrudd", evidenceText({ exit: "124 (tidsavbrudd)" })],
      ["uten tid", evidenceText({ withTime: false })],
      ["innlimt utdata", evidenceText({ exit: "ukjent (utdata lest med --stdin)" })],
      ["ingen exit-linje", evidenceText().replace("- **Exit:** 0\n", "")]
    ];
    for (const [name, text] of weak) {
      expect(codes(withEvidence("PASS", evidenceRef(text)), ctxOf({ files: { [EVIDENCE_PATH]: text } })), name).toEqual(["evidence_weak"]);
    }
  });

  it("L4: PASS krever test_ref (pass_without_test_ref); en FAIL- eller OPEN-rad krever det ikke, og uten test_ref sjekkes ikke kommandoen", () => {
    expect(codes(withEvidence("PASS", evidenceRef(), { test_ref: null }))).toEqual(["pass_without_test_ref"]);
    expect(codes(withEvidence("PASS", null, { test_ref: null }))).toEqual(["pass_without_evidence", "pass_without_test_ref"]);
    expect(codes(withEvidence("FAIL", evidenceRef(), { test_ref: null, note_no: "Se evidensen." }))).toEqual([]);
    expect(codes(withEvidence("OPEN", null, { test_ref: null }))).toEqual([]);
    const found = acceptanceProblems(withEvidence("PASS", evidenceRef(), { test_ref: null }), ctxOf()).find((p) => p.code === "pass_without_test_ref");
    expect(found?.row).toBe("DOD-07");
  });

  it("L4: git-SHA i toppteksten må være evidence_ref.git_sha (evidence_git_mismatch) i begge retninger; en topptekst uten SHA er svak evidens, ikke en mismatch", () => {
    const other = "b".repeat(40);
    const headerOther = evidenceText({ git: other });
    expect(codes(withEvidence("PASS", evidenceRef(headerOther)), ctxOf({ files: { [EVIDENCE_PATH]: headerOther } }))).toEqual(["evidence_git_mismatch"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { git_sha: other })))).toEqual(["evidence_git_mismatch"]);
    const noGit = evidenceText().replace(/- \*\*Git:\*\*.*\n/, "");
    expect(codes(withEvidence("PASS", evidenceRef(noGit)), ctxOf({ files: { [EVIDENCE_PATH]: noGit } }))).toEqual(["evidence_weak"]);
    // Samme SHA i begge: ingen funn. FAIL-evidens bindes på samme måte.
    expect(codes(withEvidence("PASS", evidenceRef()))).toEqual([]);
    expect(codes(withEvidence("FAIL", evidenceRef(headerOther), { note_no: "Se evidensen." }), ctxOf({ files: { [EVIDENCE_PATH]: headerOther } }))).toEqual(["evidence_git_mismatch"]);
  });

  it("L4: kommandoen i toppteksten må nevne radens testfil (evidence_command_unrelated): en vilkårlig kommando, kjøring uten fil, en annen fil, samme filnavn i en annen katalog, en lignende fil, en etterfølger og bare katalogen feller; riktig fil i alle former godtas", () => {
    const run = (command: string): string[] => {
      const text = evidenceText({ command });
      return codes(withEvidence("PASS", evidenceRef(text)), ctxOf({ files: { [EVIDENCE_PATH]: text } }));
    };
    for (const command of [
      "`echo hello`",
      "`pnpm test`",
      "`pnpm exec vitest run packages/contracts/test/annen-vakt.test.ts`",
      "`pnpm exec vitest run modules/core/test/syntetisk-vakt.test.ts`",
      "`pnpm exec vitest run packages/contracts/test/ny-syntetisk-vakt.test.ts`",
      "`pnpm exec vitest run packages/contracts/test/syntetisk-vakt.test.ts.bak`",
      "`pnpm exec vitest run packages/contracts/test`",
      "`pnpm exec vitest run syntetisk-vakt`",
      "`ops/acceptance/nas-ua0-gate.sh`"
    ]) expect(run(command), command).toEqual(["evidence_command_unrelated"]);
    for (const command of [
      `\`${TEST_COMMAND}\``,
      TEST_COMMAND,
      `\`pnpm exec vitest run ./${TEST_PATH}\``,
      "`pnpm exec vitest run test/syntetisk-vakt.test.ts`",
      "`pnpm exec vitest run syntetisk-vakt.test.ts`",
      `\`pnpm exec vitest run '${TEST_PATH}'\``,
      `\`pnpm exec vitest run --maxWorkers=2 ${TEST_PATH} -t x\``,
      `\`pnpm exec vitest run "${TEST_PATH}"\``
    ]) expect(run(command), command).toEqual([]);
  });

  it("L4: innlimt utdata (ingen kommando), en header uten kommandolinje og en kommando som bare står i utdataene gir evidence_command_unrelated (utdataene leses aldri for verdier)", () => {
    const stdin = evidenceText({ command: "(lest fra stdin)" });
    expect(codes(withEvidence("PASS", evidenceRef(stdin)), ctxOf({ files: { [EVIDENCE_PATH]: stdin } }))).toEqual(["evidence_command_unrelated", "evidence_weak"]);
    const noCommand = evidenceText().replace(/- \*\*Kommando:\*\*.*\n/, "");
    expect(codes(withEvidence("PASS", evidenceRef(noCommand)), ctxOf({ files: { [EVIDENCE_PATH]: noCommand } }))).toEqual(["evidence_command_unrelated"]);
    const onlyInOutput = `${evidenceText({ command: "`echo hello`" })}\n- **Kommando:** \`${TEST_COMMAND}\`\n${TEST_PATH}\n`;
    expect(codes(withEvidence("PASS", evidenceRef(onlyInOutput)), ctxOf({ files: { [EVIDENCE_PATH]: onlyInOutput } }))).toEqual(["evidence_command_unrelated"]);
    // En manglende evidensfil gir bare evidence_file_missing (ingen avledede kommandofunn).
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { path: "docs/evidence/2026-12-01-mangler.md" })))).toEqual(["evidence_file_missing"]);
  });

  it("L4: evidenceCommand og commandMentionsTest direkte: første kommandolinje i toppteksten, backticks av, 30-linjersgrensen og stien som ord", () => {
    expect(evidenceCommand(evidenceText())).toBe(TEST_COMMAND);
    expect(evidenceCommand(evidenceText({ command: "pnpm test" }))).toBe("pnpm test");
    expect(evidenceCommand(evidenceText({ command: "(lest fra stdin)" }))).toBeNull();
    expect(evidenceCommand(evidenceText({ command: "" }))).toBeNull();
    expect(evidenceCommand("")).toBeNull();
    expect(evidenceCommand("- **Kommando:** `a`\n- **Kommando:** `b`\n")).toBe("a");
    expect(evidenceCommand(`${"\n".repeat(30)}- **Kommando:** \`sent\`\n`)).toBeNull();
    expect(evidenceCommand(`${"\n".repeat(29)}- **Kommando:** \`akkurat\`\n`)).toBe("akkurat");
    // «## Utdata» langt nede (linje 37) flytter ikke grensen: toppsonen er høyst 30 linjer uansett.
    expect(evidenceCommand(`${"\n".repeat(35)}- **Kommando:** \`for-sent\`\n## Utdata\nok\n`)).toBeNull();
    expect(evidenceCommand(`${"\n".repeat(25)}- **Kommando:** \`innenfor\`\n## Utdata\nok\n`)).toBe("innenfor");
    expect(evidenceCommand("- **Kommando:** `a`\r\n## Utdata\r\n")).toBe("a");
    expect(evidenceCommand("## Utdata\n- **Kommando:** `skjult`\n")).toBeNull();
    expect(evidenceCommand("- **Kommando:** x `y` z")).toBe("x `y` z");
    expect(commandMentionsTest("vitest run a/b.test.ts", "a/b.test.ts")).toBe(true);
    expect(commandMentionsTest("vitest run b.test.ts", "a/b.test.ts")).toBe(true);
    expect(commandMentionsTest("vitest run x/a/b.test.ts", "a/b.test.ts")).toBe(true);
    expect(commandMentionsTest("vitest run c/b.test.ts", "a/b.test.ts")).toBe(false);
    expect(commandMentionsTest("vitest run xb.test.ts", "a/b.test.ts")).toBe(false);
    expect(commandMentionsTest("vitest run a/b.test.ts.bak", "a/b.test.ts")).toBe(false);
    expect(commandMentionsTest("", "a/b.test.ts")).toBe(false);
    expect(commandMentionsTest("   ", "a/b.test.ts")).toBe(false);
  });

  it("bindingen: en PASS uten bundne komponent-fingeravtrykk (evidence_unbound), mot en ukjent komponent (evidence_component_unknown) eller mot et fingeravtrykk som er endret siden (evidence_stale) feller", () => {
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { contract_fingerprints: {} })))).toEqual(["evidence_unbound"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { contract_fingerprints: { "ci.finnes-ikke": FP } })))).toEqual(["evidence_component_unknown"]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { contract_fingerprints: { "ci.contracts": `sha256:${"c".repeat(64)}` } })))).toEqual(["evidence_stale"]);
    expect(codes(withEvidence("PASS", evidenceRef()), ctxOf({ fingerprints: { "ci.contracts": `sha256:${"d".repeat(64)}` } }))).toEqual(["evidence_stale"]);
    // Et øyeblikksbilde av null (komponent uten kontraktfiler) er likt en komponent som fortsatt har null; en endring til en verdi er foreldet.
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { contract_fingerprints: { "ci.contracts": null } })), ctxOf({ fingerprints: { "ci.contracts": null } }))).toEqual([]);
    expect(codes(withEvidence("PASS", evidenceRef(evidenceText(), { contract_fingerprints: { "ci.contracts": null } })))).toEqual(["evidence_stale"]);
  });

  it("FAIL: kan stå med eller uten evidens, men krever en merknad om hva som feilet (fail_without_note); evidens på en FAIL må også holde", () => {
    expect(codes(withEvidence("FAIL", null, { note_no: "Vakten feilet ved siste kjøring." }))).toEqual([]);
    expect(codes(withEvidence("FAIL", null))).toEqual(["fail_without_note"]);
    expect(codes(withEvidence("FAIL", evidenceRef(), { note_no: "Se evidensen." }))).toEqual([]);
    expect(codes(withEvidence("FAIL", evidenceRef(evidenceText(), { sha256: "0".repeat(64) }), { note_no: "Se evidensen." }))).toEqual(["evidence_hash_mismatch"]);
  });
});

describe("K8 selvtest: tekstene (egen kort etikett, aldri e-post, URL, telefonform eller kontrolltegn)", () => {
  const fromParts = (...parts: string[]): string => parts.join("");

  it("etiketter med e-postform, URL, kontrolltegn eller lang sifferrekke gir label_bad; merknader gir note_bad", () => {
    const bad = [fromParts("navn", "@", "eksempel.invalid"), fromParts("se ", "https", "://", "eksempel.invalid"), fromParts("se ", "www", ".eksempel.invalid"), `linje${String.fromCodePoint(10)}brudd`, `skjult${String.fromCodePoint(0x200b)}tegn`, fromParts("ring ", ["12", "34", "56", "78", "90"].join(" "))];
    for (const b of bad) {
      expect(codes(mutated((m) => { row(m, "DOD-07").label_no = b; })), JSON.stringify(b)).toEqual(["label_bad"]);
      expect(codes(mutated((m) => { row(m, "DOD-07").note_no = b; })), JSON.stringify(b)).toEqual(["note_bad"]);
    }
  });

  it("for korte og for lange tekster feller schema (etikett 3-60 tegn, merknad 3-120 tegn)", () => {
    expect(codes(mutated((m) => { row(m, "DOD-07").label_no = "ab"; }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").label_no = "x".repeat(61); }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").label_no = "x".repeat(60); }))).toEqual([]);
    expect(codes(mutated((m) => { row(m, "DOD-07").note_no = "x".repeat(121); }))).toEqual(["schema"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").note_no = "x".repeat(120); }))).toEqual([]);
    expect(codes(mutated((m) => { row(m, "DOD-07").note_no = "ab"; }))).toEqual(["schema"]);
  });

  it("to rader med samme etikett (uavhengig av store/små bokstaver og mellomrom rundt) gir label_duplicate", () => {
    expect(codes(mutated((m) => { row(m, "DOD-08").label_no = row(m, "DOD-07").label_no; }))).toEqual(["label_duplicate"]);
    expect(codes(mutated((m) => { row(m, "DOD-08").label_no = String(row(m, "DOD-07").label_no).toUpperCase(); }))).toEqual(["label_duplicate"]);
    expect(codes(mutated((m) => { row(m, "DOD-08").label_no = `  ${String(row(m, "DOD-07").label_no)}  `; }))).toEqual(["label_duplicate"]);
  });
});

describe("K8: det VIRKELIGE akseptansekartet mot de virkelige porte-, skjerv- og evidensdataene", () => {
  const data = loadProgramData(ROOT);
  const reader = makeFileReader(ROOT);
  const raw: unknown = JSON.parse(readFileSync(join(ROOT, ACCEPTANCE_MAP_PATH), "utf8"));
  const realCtx: AcceptanceContext = {
    gate_ids: new Set(data.gates.map((g) => g.id)),
    path_exists: reader.path_exists,
    test_text: (p) => {
      try {
        return readFileSync(join(ROOT, p), "utf8");
      } catch {
        return null;
      }
    },
    evidence_sha256: reader.file_sha256,
    evidence_facts: reader.evidence_facts,
    evidence_command: (p) => {
      try {
        return evidenceCommand(readFileSync(join(ROOT, p), "utf8"));
      } catch {
        return null;
      }
    },
    component_fingerprint: (id) => data.components.find((c) => c.component_id === id)?.contract.fingerprint,
    pending_wps: new Set(data.components.flatMap((c) => c.pending_work.map((w) => w.wp)))
  };
  const rows = (raw as MapJson).rows;
  const real = (): MapJson => structuredClone(raw) as MapJson;
  const realCodes = (m: unknown): string[] => codes(m, realCtx);

  it("kartet består hele vakten uten funn (skjema, antall, eiere, porter, test_ref, status og evidens)", () => {
    expect(acceptanceProblems(raw, realCtx)).toEqual([]);
  });

  it("antallet er pinnet: 22 DoD-rader og 15 App C-rader i fast rekkefølge, uten duplikater", () => {
    expect(rows.filter((r) => r.kind === "dod").map((r) => r.id)).toEqual(DOD_IDS);
    expect(rows.filter((r) => r.kind === "appc").map((r) => r.id)).toEqual(APPC_IDS);
    expect(rows).toHaveLength(37);
    expect(new Set(rows.map((r) => r.label_no)).size).toBe(37);
  });

  it("hver rad har en eier, en kjent eier-WP og en port som finnes i config/program/gates", () => {
    for (const r of rows) {
      expect(typeof r.owner_wp === "string" && r.owner_wp.length > 0, `${String(r.id)} mangler eier`).toBe(true);
      expect(isKnownWp(r.owner_wp), `${String(r.id)}: ${String(r.owner_wp)}`).toBe(true);
      expect(realCtx.gate_ids.has(String(r.gate)), `${String(r.id)}: ${String(r.gate)}`).toBe(true);
    }
  });

  it("ærlig status: hver PASS i kartet har gyldig evidens, og en OPEN-rad bærer ingen evidens (en dag kan en eier-WP snu en rad til PASS, men aldri uten evidens)", () => {
    const pass = rows.filter((r) => r.status === "PASS");
    for (const r of pass) expect(r.evidence_ref, String(r.id)).not.toBeNull();
    for (const r of rows.filter((x) => x.status === "OPEN")) expect(r.evidence_ref, String(r.id)).toBeNull();
    expect(rows.filter((r) => r.status === "PASS" || r.status === "OPEN" || r.status === "FAIL")).toHaveLength(37);
  });

  it("hver rad med test_ref peker på en eksisterende testfil, og minst en rad har en reell test (kartet er ikke bare tomme løfter)", () => {
    const withTest = rows.filter((r) => r.test_ref !== null);
    expect(withTest.length).toBeGreaterThanOrEqual(5);
    for (const r of withTest) {
      expect(realCtx.path_exists(String(r.test_ref)), `${String(r.id)}: ${String(r.test_ref)}`).toBe(true);
      expect(/\.test\.(?:ts|mts)$/.test(String(r.test_ref)), String(r.test_ref)).toBe(true);
    }
  });

  it("L4: ingen rad som ikke er PASS eies av en levert WP; radene CI0 og PGA tidligere eide har en VENTENDE eier (CI0 og PGA står som medeiere)", () => {
    for (const r of rows.filter((x) => x.status !== "PASS")) expect(COMPLETED_OWNER_WPS.has(String(r.owner_wp)), `${String(r.id)}: ${String(r.owner_wp)}`).toBe(false);
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const expectedOwners: Array<[string, string, string[]]> = [
      ["DOD-07", "WP-JX3a", ["WP-CI0", "WP-PGA"]],
      ["DOD-19", "WP-CI1a", ["WP-CI0", "WP-CI3"]],
      ["DOD-22", "WP-CI1a", ["WP-PGA"]],
      ["APPC-01", "WP-CI1a", ["WP-CI0"]],
      ["APPC-03", "WP-JX3a", ["WP-CI0", "WP-PGA"]]
    ];
    for (const [id, owner, co] of expectedOwners) {
      expect(byId.get(id)?.owner_wp, id).toBe(owner);
      expect(byId.get(id)?.co_wps, id).toEqual(co);
      expect(realCtx.pending_wps?.has(owner) === true || !/^WP-CI/.test(owner), `${id}: ${owner} er ventende i indeksen`).toBe(true);
    }
    // De tre CI0-testene kartet peker på er fortsatt koblet til CI0 som medeier (leverandøren av vakten er ikke glemt).
    for (const r of rows.filter((x) => typeof x.test_ref === "string" && String(x.test_ref).includes("wpci0-"))) expect(r.co_wps as string[], String(r.id)).toContain("WP-CI0");
  });

  it("ci.contracts eier kartet som en tilstandsfil, og hver CI-eier har planlagt arbeid i en ci.*-skjerv (kartet er koblet til programindeksen)", () => {
    const shard = data.components.find((c) => c.component_id === "ci.contracts");
    expect(shard?.state_store.files).toContain(ACCEPTANCE_MAP_PATH);
    const owners = new Set(rows.map((r) => String(r.owner_wp)));
    const ciOwners = [...owners].filter((o) => /^WP-CI(?:[1-9]|1\d)/.test(o));
    expect(ciOwners.length).toBeGreaterThanOrEqual(8);
    for (const o of ciOwners) expect(realCtx.pending_wps?.has(o), o).toBe(true);
  });

  it("vakten er koblet til de virkelige dataene (ikke vakuøs): hver av disse endringene i det virkelige kartet feller riktig regel", () => {
    expect(realCodes(real())).toEqual([]);
    const flip = real();
    // `test_ref` nulles uttrykkelig: radene får testreferanser etter hvert som eier-WP-ene leverer (WP-CI1b satte DOD-01..03).
    Object.assign(row(flip, "DOD-01"), { status: "PASS", test_ref: null });
    expect(realCodes(flip)).toEqual(["pass_without_evidence", "pass_without_test_ref"]);
    const noOwner = real();
    row(noOwner, "DOD-02").owner_wp = "";
    expect(realCodes(noOwner)).toEqual(["owner_missing"]);
    const badOwner = real();
    row(badOwner, "DOD-03").owner_wp = "WP-ZZ9";
    expect(realCodes(badOwner)).toEqual(["owner_unknown"]);
    const badGate = real();
    row(badGate, "APPC-01").gate = "G9";
    expect(realCodes(badGate)).toEqual(["schema"]);
    const absentGate = real();
    row(absentGate, "APPC-01").gate = "G18";
    expect(realCodes(absentGate)).toEqual(["gate_unknown"]);
    const fewer = real();
    fewer.rows.pop();
    expect(realCodes(fewer)).toEqual(["count", "id_missing"]);
    const missingTest = real();
    row(missingTest, "DOD-07").test_ref = "packages/contracts/test/finnes-ikke.test.ts";
    expect(realCodes(missingTest)).toEqual(["test_ref_missing"]);
    const unindexed = real();
    row(unindexed, "DOD-04").owner_wp = "WP-CI11a";
    expect(realCodes(unindexed)).toEqual(["owner_not_in_index"]);
    const withEvidence = real();
    Object.assign(row(withEvidence, "DOD-05"), { evidence_ref: evidenceRef() });
    expect(realCodes(withEvidence)).toEqual(["open_with_evidence"]);
    const completedOwner = real();
    row(completedOwner, "DOD-07").owner_wp = "WP-CI0";
    row(completedOwner, "DOD-07").co_wps = ["WP-PGA"];
    expect(realCodes(completedOwner)).toEqual(["owner_wp_completed"]);
    const passNoTest = real();
    Object.assign(row(passNoTest, "DOD-01"), { status: "PASS", evidence_ref: evidenceRef(), test_ref: null });
    expect(realCodes(passNoTest)).toContain("pass_without_test_ref");
  });

  it("filen er ren JSON med avsluttende linjeskift, uten BOM og uten tabulatorer (diffvennlig, én rad pr linje)", () => {
    const text = readFileSync(join(ROOT, ACCEPTANCE_MAP_PATH), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    expect(text.includes(String.fromCodePoint(9))).toBe(false);
    expect(text.split("\n").filter((l) => l.includes('"id":'))).toHaveLength(37);
  });
});
