import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseEvidenceFacts } from "../src/program/evidence-header.ts";
import { loadProgramData, makeFileReader } from "../src/program/fs-loader.ts";
import { normalizeLineEndings, sha256Hex } from "../src/program/hash.ts";
import { ACCEPTANCE_MAP_PATH, APPC_COUNT, DOD_COUNT, acceptanceProblems, isKnownWp, type AcceptanceContext } from "./wpci0-acceptance-lib.ts";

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
const OWNERS = ["WP-CI1a", "WP-CI2", "WP-DX3", "WP-EV8", "WP-JX3a", "WP-PGA", "WP-CC", "WP-OR1", "WP-FT"];
const GATES = ["G02", "G03", "G04", "G06", "G09", "G10", "G12", "G15", "G17"];
const FP = `sha256:${"b".repeat(64)}`;
const GIT = "a".repeat(40);
const EVIDENCE_PATH = "docs/evidence/2026-12-01-syntetisk.md";
const TEST_PATH = "packages/contracts/test/syntetisk-vakt.test.ts";

/** Evidensfilens faste topptekst slik `record-evidence.mjs` skriver den; hver parameter svekker teksten på nøyaktig én måte. */
function evidenceText(opts: { exit?: string; dirty?: boolean; withTime?: boolean } = {}): string {
  const lines = ["# Evidens", ""];
  if (opts.withTime !== false) lines.push("- **Tidspunkt (UTC):** 2026-12-01T10:00:00Z");
  lines.push(`- **Git:** \`${GIT}\`${opts.dirty === true ? " (ucommittede endringer)" : ""}`);
  lines.push(`- **Exit:** ${opts.exit ?? "0"}`, "- **Kommando:** `pnpm test`", "", "## Utdata", "ok");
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

  it("en CI-eier må ha planlagt arbeid i programindeksen (pending_work), ellers owner_not_in_index; WP-CI0 er levert og er unntatt; uten indeksopplysning hoppes regelen over", () => {
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI9"; }))).toEqual(["owner_not_in_index"]);
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI9"; }), ctxOf({ pending: ["WP-CI1a", "WP-CI2", "WP-CI9"] }))).toEqual([]);
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI0"; }))).toEqual([]);
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-CI9"; }), ctxOf({ pending: null }))).toEqual([]);
    // En eier i en annen plans familie kreves ikke i indeksen (kun CI-eiere har skjerver med pending_work).
    expect(codes(mutated((m) => { row(m, "DOD-07").owner_wp = "WP-DX3"; }))).toEqual([]);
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

  it("en test med test.each, describe+it eller it.skip-kall regnes likevel som en testfil (kun reelle kall teller)", () => {
    expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: "describe('a', () => { it('b', () => {}); });\n" }))).toEqual([]);
    expect(codes(...withTest(TEST_PATH, { [TEST_PATH]: "test.each([1])('a %s', () => {});\n" }))).toEqual([]);
  });
});

describe("K8 selvtest: status og evidens (ingen PASS uten PGA-evidens)", () => {
  const withEvidence = (status: string, ref: unknown, over: Json = {}): MapJson => mutated((m) => { Object.assign(row(m, "DOD-07"), { status, evidence_ref: ref, ...over }); });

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
    row(flip, "DOD-01").status = "PASS";
    expect(realCodes(flip)).toEqual(["pass_without_evidence"]);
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
  });

  it("filen er ren JSON med avsluttende linjeskift, uten BOM og uten tabulatorer (diffvennlig, én rad pr linje)", () => {
    const text = readFileSync(join(ROOT, ACCEPTANCE_MAP_PATH), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    expect(text.includes(String.fromCodePoint(9))).toBe(false);
    expect(text.split("\n").filter((l) => l.includes('"id":'))).toHaveLength(37);
  });
});
