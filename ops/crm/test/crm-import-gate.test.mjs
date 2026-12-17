import { spawnSync } from "node:child_process";
import * as realFs from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GATE_FAIL_CODES, GATE_WARN_CODES, REPO_ROOT, ToolError, canonicalJson } from "../crm-common.mjs";
import { EXIT_BY_VERDICT, GATE_REASON_TEXT, USAGE, evaluateGate, main, normaliseOptions, renderVerdictText } from "../crm-import-gate.mjs";
import { COPYLEFT_LICENCE_IDS } from "../crm-inventory.mjs";
import { captureIo, deepCopy, getScanner, inventoryOf, link, makeWorkspace, miniCrm, plantedSecrets, readAllText, reseal, snapshot, writeTree } from "./helpers.mjs";

/**
 * WP-JX4a (JX4-08): importgaten. Hver forbudt kategori snur PASS til FAIL ALENE; avkortet, tomt og ugyldig inventar er aldri en stille PASS; ukjent lisens er WARN som krever eierens beslutning.
 */
const spaces = [];
const ws = (label) => {
  const w = makeWorkspace(label);
  spaces.push(w);
  return w;
};
afterAll(() => {
  for (const w of spaces) w.cleanup();
});

/** Det rene treet: miniCrm med en kjent lisens også i den andre modulen, slik at ingenting gir WARN eller FAIL. */
const cleanFiles = () => {
  const f = miniCrm();
  f["reports/pyproject.toml"] = f["reports/pyproject.toml"].replace("Proprietary-Custom", "MIT");
  return f;
};
const codes = (verdict) => verdict.reasons.map((r) => r.code);
const evaluateTree = async (files, options = {}, limits = {}, fs) => {
  const w = ws("gate");
  writeTree(w.src, files);
  const inv = await inventoryOf(w.src, limits, fs);
  return { w, inv, verdict: evaluateGate(inv, options) };
};
const writeInventoryFile = (w, inv, name = "inventory.json") => {
  const p = join(w.base, name);
  realFs.writeFileSync(p, canonicalJson(inv));
  return p;
};
const run = async (argv, deps = {}) => {
  const cap = captureIo();
  const code = await main(argv, cap.io, deps);
  return { code, out: cap.out(), err: cap.err() };
};

describe("grunnlinjen: et rent inventar gir PASS", () => {
  it("PASS uten årsaker, exit-kode 0, og dommen er deterministisk", async () => {
    const { inv, verdict } = await evaluateTree(cleanFiles());
    expect(verdict).toMatchObject({ verdict: "PASS", reasons: [], scope: { intended: null, files_in_scope: 16, modules_in_scope: 2 }, inventory_content_hash: inv.content_hash, decisions_applied: { licence_decided: [], history_accepted: false } });
    expect(EXIT_BY_VERDICT[verdict.verdict]).toBe(0);
    expect(evaluateGate(inv)).toEqual(verdict);
    expect(Object.values(EXIT_BY_VERDICT).filter((c) => c === 0)).toHaveLength(1);
  });

  it("årsakskodene er lukkede og har en forklaring hver", () => {
    expect(GATE_FAIL_CODES).toHaveLength(10);
    expect(GATE_WARN_CODES).toEqual(["unknown_licence", "vcs_history_unscanned", "copyleft_declared", "data_dump_present"]);
    for (const c of [...GATE_FAIL_CODES, ...GATE_WARN_CODES]) expect(typeof GATE_REASON_TEXT[c]).toBe("string");
    expect(Object.keys(GATE_REASON_TEXT).sort()).toEqual([...GATE_FAIL_CODES, ...GATE_WARN_CODES].sort());
  });
});

describe("hver forbudt kategori snur PASS til FAIL ALENE", () => {
  const token = plantedSecrets(41).token;
  const CASES = [
    ["hemmelighetsfunn i innhold", { "config/settings.txt": `key = ${token}\n` }, "secret_finding"],
    ["byggutdata", { "lib/compiled.pyc": "not really bytecode\n" }, "build_output"],
    ["avhengighetsbuffer", { "node_modules/dep/index.js": "x\n" }, "dependency_cache"],
    ["ukjent binærfil", { "blob.bin": Buffer.from([0, 1, 2, 3, 4]) }, "unknown_binary"]
  ];
  it.each(CASES)("%s", async (_name, extra, expected) => {
    const base = await evaluateTree(cleanFiles());
    expect(base.verdict.verdict).toBe("PASS");
    const { verdict } = await evaluateTree({ ...cleanFiles(), ...extra });
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toEqual([expected]);
    expect(verdict.reasons[0]).toMatchObject({ severity: "FAIL", count: 1 });
    expect(verdict.reasons[0].examples).toHaveLength(1);
    expect(EXIT_BY_VERDICT[verdict.verdict]).toBe(1);
  });

  it("varianter: hver av dem gir FAIL med riktig kode", async () => {
    const t = plantedSecrets(42);
    const VARIANTS = [
      [{ ".env": "A=1\n" }, "secret_finding"],
      [{ "keys/id_rsa": "not a key\n" }, "secret_finding"],
      [{ [`docs/${t.token}.md`]: "harmless\n" }, "secret_finding"],
      [{ "k/key.txt": `${t.pem}\n` }, "secret_finding"],
      [{ "dist/bundle.js": "b\n" }, "build_output"],
      [{ "target/classes/A.class": "c\n" }, "build_output"],
      [{ "public/app.min.js": "m\n" }, "build_output"],
      [{ "vendor/lib/x.php": "<?php\n" }, "dependency_cache"],
      [{ ".venv/bin/python": "p\n" }, "dependency_cache"],
      [{ "evil.js": Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0]) }, "unknown_binary"],
      [{ "photo.png": "this is text\n" }, "unknown_binary"],
      [{ "empty.png": "" }, "unknown_binary"],
      [{ "archive.zip": Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x61, 0x62, 0x63]) }, "unknown_binary"]
    ];
    for (const [extra, expected] of VARIANTS) {
      const { verdict } = await evaluateTree({ ...cleanFiles(), ...extra });
      expect(verdict.verdict, JSON.stringify(Object.keys(extra))).toBe("FAIL");
      expect(codes(verdict)).toContain(expected);
    }
  });

  it("tillatte binærfiler (riktig endelse og magiske bytes) gir ikke FAIL", async () => {
    const { verdict } = await evaluateTree({ ...cleanFiles(), "img/a.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), "doc/x.pdf": "%PDF-1.4\n", "fonts/f.woff2": Buffer.concat([Buffer.from("wOF2"), Buffer.from([0, 1])]) });
    expect(verdict.verdict).toBe("PASS");
  });
});

describe("symlenker, ulesbare oppføringer og spesialfiler", () => {
  it("en symlenke ut av roten (eller som ikke kan løses opp) er FAIL; en symlenke inni roten er ikke det", async () => {
    const w = ws("gate-links");
    writeTree(join(w.base, "outside"), { "x.txt": "x\n" });
    writeTree(w.src, cleanFiles());
    link("README.md", join(w.src, "alias-inside.md"));
    expect(evaluateGate(await inventoryOf(w.src)).verdict).toBe("PASS");
    link(join(w.base, "outside"), join(w.src, "out-dir"));
    const out = evaluateGate(await inventoryOf(w.src));
    expect(out.verdict).toBe("FAIL");
    expect(codes(out)).toEqual(["symlink_out_of_root"]);
    expect(out.reasons[0].examples).toEqual(["out-dir"]);
    link("nowhere/at/all", join(w.src, "dangling"));
    const both = evaluateGate(await inventoryOf(w.src));
    expect(both.reasons[0]).toMatchObject({ code: "symlink_out_of_root", count: 2 });
  });

  it("en fil som ikke kunne åpnes og en katalog som ikke kunne listes er FAIL unreadable_file", async () => {
    const eacces = () => Object.assign(new Error("x"), { code: "EACCES" });
    const files = { ...cleanFiles(), "locked/inner.txt": "i\n", "secret-file.txt": "s\n" };
    const { verdict } = await evaluateTree(files, {}, {}, {
      openSync: (p, f) => {
        if (Buffer.from(p).toString("utf8").endsWith("/secret-file.txt")) throw eacces();
        return realFs.openSync(p, f);
      },
      readdirSync: (p, o) => {
        if (Buffer.from(p).toString("utf8").endsWith("/locked")) throw eacces();
        return realFs.readdirSync(p, o);
      }
    });
    expect(verdict.verdict).toBe("FAIL");
    const r = verdict.reasons.find((x) => x.code === "unreadable_file");
    expect(r.examples).toEqual(["locked", "secret-file.txt"]);
  });

  it("en spesialfil (FIFO) er FAIL unreadable_file", async () => {
    const w = ws("gate-fifo");
    writeTree(w.src, cleanFiles());
    expect(spawnSync("mkfifo", [join(w.src, "pipe")]).status).toBe(0);
    const verdict = evaluateGate(await inventoryOf(w.src));
    expect(verdict.verdict).toBe("FAIL");
    expect(verdict.reasons).toMatchObject([{ code: "unreadable_file", examples: ["pipe"] }]);
  });

  it("et håndlaget, GYLDIG inventar med en uleset fil uten avkorting er likevel FAIL (forsvar i dybden)", async () => {
    const { inv } = await evaluateTree(cleanFiles());
    const copy = deepCopy(inv);
    copy.files[0].content = "unread";
    copy.files[0].sha256 = null;
    copy.files[0].flags = ["oversize_not_read"];
    copy.totals.unscanned += 1;
    const verdict = evaluateGate(reseal(copy));
    expect(copy.truncated).toBe(false);
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toEqual(["unreadable_file"]);
  });

  it("et håndlaget, GYLDIG inventar med en fil i kategorien dependency_cache er FAIL dependency_cache ALENE (inventaret beskjærer slike kataloger selv, så kategorien når kun gaten via et redigert inventar)", async () => {
    const { inv } = await evaluateTree(cleanFiles());
    expect(inv.categories.dependency_cache).toBe(0);
    const copy = deepCopy(inv);
    const target = copy.files.find((f) => f.category === "source");
    target.category = "dependency_cache";
    copy.categories.source -= 1;
    copy.categories.dependency_cache += 1;
    const verdict = evaluateGate(reseal(copy));
    expect(verdict.verdict).toBe("FAIL");
    expect(verdict.reasons).toEqual([{ code: "dependency_cache", severity: "FAIL", count: 1, examples: [target.path] }]);
    // utenfor omfanget teller den ikke
    const scoped = evaluateGate(reseal(copy), { intended: ["docs"] });
    expect(codes(scoped)).not.toContain("dependency_cache");
  });
});

describe("avkortet, tomt og ugyldig inventar er aldri en stille PASS", () => {
  const files = { ...cleanFiles(), "a/b/c/d/e/deep.txt": "d\n", "big.txt": "y".repeat(200) };
  const CAPS = [
    ["file_count_cap", { maxFiles: 5 }],
    ["depth_cap", { maxDepth: 2 }],
    ["file_size_cap", { maxFileBytes: 100 }],
    ["total_bytes_cap", { maxTotalBytes: 300 }]
  ];
  it.each(CAPS)("%s gir FAIL inventory_truncated", async (reason, limits) => {
    const { inv, verdict } = await evaluateTree(files, {}, limits);
    expect(inv.truncation.map((t) => t.reason)).toContain(reason);
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toContain("inventory_truncated");
    expect(verdict.reasons.find((r) => r.code === "inventory_truncated").examples.some((e) => e.startsWith(`${reason}:`))).toBe(true);
  });

  it("findings_cap og candidates_cap gir også FAIL inventory_truncated", async () => {
    const t = (n) => `${plantedSecrets(n).token}\n`;
    const a = await evaluateTree({ "a.txt": t(51), "b.txt": t(52), "c.txt": t(53) }, {}, { maxFindings: 1 });
    expect(codes(a.verdict)).toContain("inventory_truncated");
    const b = await evaluateTree({ "db/migrations/1.sql": "CREATE TABLE a (x int);\nCREATE TABLE b (x int);\n" }, {}, { maxCandidates: 1 });
    expect(codes(b.verdict)).toContain("inventory_truncated");
  });

  it("avkortingen teller også når de valgte stiene ligger helt utenfor det som ble avkortet", async () => {
    const { verdict } = await evaluateTree(files, { intended: ["src"] }, { maxDepth: 2 });
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toContain("inventory_truncated");
    expect(verdict.scope.files_in_scope).toBeGreaterThan(0);
  });

  it("tom kilde er FAIL empty_inventory; en kilde med kun avgrensede kataloger likeså", async () => {
    const empty = await evaluateTree({});
    expect(empty.verdict.verdict).toBe("FAIL");
    expect(codes(empty.verdict)).toEqual(["empty_inventory"]);
    const onlyPruned = await evaluateTree({ "node_modules/x/index.js": "x\n" });
    expect(onlyPruned.verdict.verdict).toBe("FAIL");
    expect(codes(onlyPruned.verdict)).toEqual(["dependency_cache", "empty_inventory"]);
  });

  it("en valgt sti uten treff er FAIL intended_path_unmatched (og tomt omfang er FAIL empty_inventory)", async () => {
    const { verdict } = await evaluateTree(cleanFiles(), { intended: ["no/such/path"] });
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toEqual(["empty_inventory", "intended_path_unmatched"]);
    expect(verdict.reasons.find((r) => r.code === "intended_path_unmatched").examples).toEqual(["no/such/path"]);
    const mixed = evaluateGate((await evaluateTree(cleanFiles())).inv, { intended: ["src", "no/such"] });
    expect(mixed.verdict).toBe("FAIL");
    expect(codes(mixed)).toEqual(["intended_path_unmatched"]);
  });

  it("ugyldig eller endret inventar er FAIL inventory_invalid uten å kaste, og hashen er ukjent", async () => {
    const { inv } = await evaluateTree(cleanFiles());
    const tampered = deepCopy(inv);
    tampered.files[0].size += 1;
    const edited = deepCopy(inv);
    edited.categories.source += 1;
    for (const bad of [tampered, edited, null, [], "x", 42, {}, { ...deepCopy(inv), extra: 1 }]) {
      const v = evaluateGate(bad);
      expect(v.verdict).toBe("FAIL");
      expect(codes(v)).toEqual(["inventory_invalid"]);
      expect(v.inventory_content_hash).toBeNull();
      expect(v.scope).toEqual({ intended: null, files_in_scope: 0, modules_in_scope: 0 });
    }
  });
});

describe("lisens og versjonshistorikk: WARN som krever eierens beslutning", () => {
  it("ukjent lisens er WARN (exit 3), og en eierbeslutning for modulen gir PASS", async () => {
    const { inv, verdict } = await evaluateTree(miniCrm());
    expect(verdict.verdict).toBe("WARN");
    expect(verdict.reasons).toEqual([{ code: "unknown_licence", severity: "WARN", count: 1, examples: ["reports"] }]);
    expect(EXIT_BY_VERDICT.WARN).toBe(3);
    const decided = evaluateGate(inv, { licenceDecided: ["reports"] });
    expect(decided.verdict).toBe("PASS");
    expect(decided.decisions_applied.licence_decided).toEqual(["reports"]);
    expect(() => evaluateGate(inv, { licenceDecided: ["no-such-module"] })).toThrow(ToolError);
  });

  it("status uten kjent lisens: missing, file_only og declared_unknown gir alle WARN; kun declared_known er stille", async () => {
    const files = {
      "known/package.json": JSON.stringify({ name: "k", license: "MIT" }),
      "unknown/package.json": JSON.stringify({ name: "u", license: "UNLICENSED" }),
      "fileonly/package.json": JSON.stringify({ name: "f" }),
      "fileonly/LICENSE": "text\n",
      "missing/package.json": JSON.stringify({ name: "m" })
    };
    const { inv, verdict } = await evaluateTree(files);
    expect(verdict.verdict).toBe("WARN");
    expect(verdict.reasons[0]).toMatchObject({ code: "unknown_licence", count: 3, examples: ["fileonly", "missing", "unknown"] });
    const part = evaluateGate(inv, { licenceDecided: ["fileonly", "missing"] });
    expect(part.reasons[0]).toMatchObject({ count: 1, examples: ["unknown"] });
    expect(evaluateGate(inv, { licenceDecided: ["fileonly", "missing", "unknown"] }).verdict).toBe("PASS");
  });

  it("kun moduler med filer i omfanget trenger en lisensbeslutning", async () => {
    const { inv } = await evaluateTree(miniCrm());
    expect(evaluateGate(inv, { intended: ["src"] }).verdict).toBe("PASS");
    expect(evaluateGate(inv, { intended: ["reports"] }).verdict).toBe("WARN");
    expect(evaluateGate(inv, { intended: ["reports/app.py"] }).verdict).toBe("WARN");
  });

  it("versjonshistorikk i kilden (.git som katalog eller fil) er WARN, og eieren kan akseptere den", async () => {
    for (const files of [{ ...cleanFiles(), ".git/config": "[core]\n" }, { ...cleanFiles(), ".git": "gitdir: ../x\n" }]) {
      const { inv, verdict } = await evaluateTree(files);
      expect(verdict.verdict).toBe("WARN");
      expect(verdict.reasons).toEqual([{ code: "vcs_history_unscanned", severity: "WARN", count: 1, examples: [".git"] }]);
      const accepted = evaluateGate(inv, { historyAccepted: true });
      expect(accepted.verdict).toBe("PASS");
      expect(accepted.decisions_applied.history_accepted).toBe(true);
    }
  });

  it("en FAIL-årsak vinner over WARN, men begge listes", async () => {
    const { verdict } = await evaluateTree({ ...miniCrm(), "dist/x.js": "x\n" });
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toEqual(["build_output", "unknown_licence"]);
    expect(verdict.reasons.map((r) => r.severity)).toEqual(["FAIL", "WARN"]);
  });
});

describe("kopivenstre-lisens og datadumper: WARN som krever eierens beslutning, aldri en stille PASS (fiksrunde 1, F5)", () => {
  const FAMILY = ["AGPL-3.0", "AGPL-3.0-only", "AGPL-3.0-or-later", "GPL-2.0", "GPL-2.0-only", "GPL-2.0-or-later", "GPL-3.0", "GPL-3.0-only", "GPL-3.0-or-later", "LGPL-2.1", "LGPL-2.1-only", "LGPL-2.1-or-later", "LGPL-3.0", "LGPL-3.0-only", "LGPL-3.0-or-later"];
  const OTHER_KNOWN = ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0", "0BSD", "Unlicense", "CC0-1.0"];
  const licensed = (license) => ({ ...cleanFiles(), "copyleft/package.json": JSON.stringify({ name: "c", license }) });
  /** Et GYLDIG inventar (omforseglet) der rotmodulen har akkurat disse lisensfeltene. */
  const withFields = async (values, status) => {
    const { inv } = await evaluateTree(cleanFiles());
    const copy = deepCopy(inv);
    const root = copy.modules.find((m) => m.id === ".");
    root.licence_fields = values.map((value, i) => ({ manifest: i === 0 ? "package.json" : `extra${i}/package.json`, value }));
    root.licence_status = status;
    return reseal(copy);
  };
  const DUMPS = { "backup/dump.sql": "-- dump\n", "data/export.csv": "id,name\n", "data/x.ndjson": "{}\n" };

  it("familien er nøyaktig GPL-, LGPL- og AGPL-id-ene blant de kjente lisens-id-ene", () => {
    expect([...COPYLEFT_LICENCE_IDS].sort()).toEqual([...FAMILY].sort());
    expect(Object.isFrozen(COPYLEFT_LICENCE_IDS)).toBe(true);
  });

  it.each(FAMILY)("%s er WARN copyleft_declared (exit 3), og --licence-decided for modulen avgjør den", async (id) => {
    const { inv, verdict } = await evaluateTree(licensed(id));
    expect(verdict.verdict).toBe("WARN");
    expect(verdict.reasons).toEqual([{ code: "copyleft_declared", severity: "WARN", count: 1, examples: ["copyleft"] }]);
    expect(EXIT_BY_VERDICT[verdict.verdict]).toBe(3);
    expect(evaluateGate(inv, { licenceDecided: ["copyleft"] }).verdict).toBe("PASS");
    expect(evaluateGate(inv, { licenceDecided: ["reports"] }).verdict).toBe("WARN");
  });

  it.each(OTHER_KNOWN)("%s er en kjent lisens utenfor familien: PASS", async (id) => {
    const { verdict } = await evaluateTree(licensed(id));
    expect(verdict).toMatchObject({ verdict: "PASS", reasons: [] });
  });

  it("er ett av flere lisensfelt i modulen kopivenstre, er modulen WARN; et ukjent felt i tillegg gir begge kodene, og én beslutning avgjør begge", async () => {
    const mixed = evaluateGate(await withFields(["GPL-3.0", "MIT"], "declared_known"));
    expect(mixed.verdict).toBe("WARN");
    expect(mixed.reasons).toEqual([{ code: "copyleft_declared", severity: "WARN", count: 1, examples: ["."] }]);
    const both = evaluateGate(await withFields(["GPL-3.0", "UNLICENSED"], "declared_unknown"));
    expect(codes(both)).toEqual(["unknown_licence", "copyleft_declared"]);
    expect(both.reasons.map((r) => r.severity)).toEqual(["WARN", "WARN"]);
    expect(evaluateGate(await withFields(["GPL-3.0", "UNLICENSED"], "declared_unknown"), { licenceDecided: ["."] }).verdict).toBe("PASS");
    expect(codes(evaluateGate(await withFields(["  GPL-3.0 "], "declared_known")))).toEqual(["copyleft_declared"]);
  });

  it("kun den nøyaktige id-en teller (heuristikk): en annen skrivemåte eller et uttrykk er ukjent lisens, aldri stille", async () => {
    for (const value of ["gpl-3.0", "GPL-3.0+", "GPL-3.0-or-later OR MIT", "(MIT AND GPL-2.0)", "GNU General Public License v3"]) {
      const verdict = evaluateGate(await withFields([value], "declared_unknown"));
      expect(codes(verdict), value).toEqual(["unknown_licence"]);
      expect(verdict.verdict).toBe("WARN");
    }
  });

  it("kun moduler med filer i omfanget trenger beslutningen", async () => {
    const { inv } = await evaluateTree(licensed("AGPL-3.0"));
    expect(evaluateGate(inv, { intended: ["src"] }).verdict).toBe("PASS");
    expect(codes(evaluateGate(inv, { intended: ["copyleft"] }))).toEqual(["copyleft_declared"]);
    expect(codes(evaluateGate(inv, { intended: ["copyleft/package.json"] }))).toEqual(["copyleft_declared"]);
  });

  it("datadumper er WARN data_dump_present (exit 3): antall er filer, eksemplene sortert, og kun --data-dumps-accepted (dataDumpsAccepted) avgjør den", async () => {
    const { inv, verdict } = await evaluateTree({ ...cleanFiles(), ...DUMPS });
    expect(inv.categories.data_dump).toBe(3);
    expect(verdict.verdict).toBe("WARN");
    expect(verdict.reasons).toEqual([{ code: "data_dump_present", severity: "WARN", count: 3, examples: ["backup/dump.sql", "data/export.csv", "data/x.ndjson"] }]);
    expect(EXIT_BY_VERDICT[verdict.verdict]).toBe(3);
    expect(verdict.decisions_applied).toEqual({ licence_decided: [], history_accepted: false, data_dumps_accepted: false });
    for (const other of [{ historyAccepted: true }, { licenceDecided: ["reports"] }, { licenceDecided: ["."] }]) expect(codes(evaluateGate(inv, other)), JSON.stringify(other)).toEqual(["data_dump_present"]);
    const accepted = evaluateGate(inv, { dataDumpsAccepted: true });
    expect(accepted.verdict).toBe("PASS");
    expect(accepted.reasons).toEqual([]);
    expect(accepted.decisions_applied).toEqual({ licence_decided: [], history_accepted: false, data_dumps_accepted: true });
  });

  it("én enkelt datadump er nok, og kun dumper i omfanget teller", async () => {
    const { inv } = await evaluateTree({ ...cleanFiles(), "data/export.csv": "id\n" });
    expect(codes(evaluateGate(inv))).toEqual(["data_dump_present"]);
    expect(evaluateGate(inv, { intended: ["src"] }).verdict).toBe("PASS");
    expect(codes(evaluateGate(inv, { intended: ["src", "data"] }))).toEqual(["data_dump_present"]);
    expect(codes(evaluateGate(inv, { intended: ["data/export.csv"] }))).toEqual(["data_dump_present"]);
  });

  it("en FAIL-årsak vinner over de nye advarslene, men alle listes i lukket rekkefølge", async () => {
    const { verdict } = await evaluateTree({ ...licensed("GPL-3.0"), ...DUMPS, "dist/x.js": "x\n" });
    expect(verdict.verdict).toBe("FAIL");
    expect(codes(verdict)).toEqual(["build_output", "copyleft_declared", "data_dump_present"]);
    expect(verdict.reasons.map((r) => r.severity)).toEqual(["FAIL", "WARN", "WARN"]);
  });

  it("teksten sier at det er en heuristikk og ingen juridisk vurdering, og at eieren avgjør", () => {
    for (const code of ["copyleft_declared", "data_dump_present"]) {
      expect(GATE_REASON_TEXT[code], code).toContain("heuristikk");
      expect(GATE_REASON_TEXT[code], code).toContain("ikke en juridisk vurdering");
      expect(GATE_REASON_TEXT[code], code).toContain("eieren avgjør");
    }
    expect(GATE_REASON_TEXT.copyleft_declared).toContain("GPL");
    expect(GATE_REASON_TEXT.data_dump_present).toContain("datadump");
  });

  it("kommandolinjen: exit 3 og WARN-linjer uten valget, exit 0 med det; --licence-decided avgjør kopivenstre; gate.json har beslutningene", async () => {
    const w = ws("main-f5");
    writeTree(w.src, { ...licensed("LGPL-2.1"), ...DUMPS });
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    const warn = await run(["--inventory", file]);
    expect(warn.code).toBe(3);
    expect(warn.out).toContain("WARN copyleft_declared: 1");
    expect(warn.out).toContain("WARN data_dump_present: 3");
    expect(warn.out).toContain(GATE_REASON_TEXT.data_dump_present);
    expect(warn.out).toContain("datadumper akseptert: nei");
    const onlyLicence = await run(["--inventory", file, "--licence-decided", "copyleft"]);
    expect(onlyLicence.code).toBe(3);
    expect(onlyLicence.out).not.toContain("copyleft_declared");
    const onlyDumps = await run(["--inventory", file, "--data-dumps-accepted"]);
    expect(onlyDumps.code).toBe(3);
    expect(onlyDumps.out).not.toContain("data_dump_present");
    expect(onlyDumps.out).toContain("datadumper akseptert: ja");
    const out = w.out("gate");
    const pass = await run(["--inventory", file, "--licence-decided", "copyleft", "--data-dumps-accepted", "--out", out]);
    expect(pass.code).toBe(0);
    const written = JSON.parse(realFs.readFileSync(join(out, "gate.json"), "utf8"));
    expect(written.verdict).toBe("PASS");
    expect(written.decisions_applied).toEqual({ licence_decided: ["copyleft"], history_accepted: false, data_dumps_accepted: true });
    expect(USAGE).toContain("--data-dumps-accepted");
    expect((await run(["--help"])).out).toBe(USAGE);
  });
});

describe("--intended: omfang etter sti (med katalogsgrense), også for avgrensede kataloger", () => {
  const tree = () => ({
    ...cleanFiles(),
    "outside/.env": "A=1\n",
    "src2/.env": "B=2\n",
    "a/src/ok.js": "ok\n",
    "a/node_modules/x/y.js": "y\n"
  });

  it("det som ligger utenfor de valgte stiene ignoreres, det som ligger innenfor teller", async () => {
    const { inv } = await evaluateTree(tree());
    expect(evaluateGate(inv).verdict).toBe("FAIL");
    const src = evaluateGate(inv, { intended: ["src"] });
    expect(src.verdict).toBe("PASS");
    expect(src.scope).toEqual({ intended: ["src"], files_in_scope: 4, modules_in_scope: 1 });
    expect(evaluateGate(inv, { intended: ["src", "outside"] }).reasons.map((r) => r.code)).toEqual(["secret_finding"]);
  });

  it("katalogsgrensen: «src» treffer ikke «src2», og en avsluttende skråstrek spiller ingen rolle", async () => {
    const { inv } = await evaluateTree(tree());
    const a = evaluateGate(inv, { intended: ["src"] });
    const b = evaluateGate(inv, { intended: ["src/"] });
    expect(b).toEqual(a);
    expect(a.scope.files_in_scope).toBe(4);
    expect(evaluateGate(inv, { intended: ["src2"] }).reasons.map((r) => r.code)).toEqual(["secret_finding"]);
    expect(evaluateGate(inv, { intended: ["sr"] }).reasons.map((r) => r.code)).toEqual(["empty_inventory", "intended_path_unmatched"]);
  });

  it("enkeltfiler kan velges, og dubletter og rekkefølge har ingen betydning", async () => {
    const { inv } = await evaluateTree(tree());
    const one = evaluateGate(inv, { intended: ["src/server.js"] });
    expect(one.verdict).toBe("PASS");
    expect(one.scope.files_in_scope).toBe(1);
    const x = evaluateGate(inv, { intended: ["src", "docs", "src"] });
    const y = evaluateGate(inv, { intended: ["docs", "src"] });
    expect(x).toEqual(y);
    expect(x.scope.intended).toEqual(["docs", "src"]);
  });

  it("en avgrenset katalog under en valgt sti teller; en ved siden av gjør det ikke; en valgt sti UNDER den teller også", async () => {
    const { inv } = await evaluateTree(tree());
    expect(codes(evaluateGate(inv, { intended: ["a"] }))).toEqual(["dependency_cache"]);
    expect(evaluateGate(inv, { intended: ["a/src"] }).verdict).toBe("PASS");
    const under = evaluateGate(inv, { intended: ["a/node_modules/x"] });
    expect(under.verdict).toBe("FAIL");
    expect(codes(under)).toEqual(["dependency_cache", "empty_inventory"]);
    expect(under.reasons.some((r) => r.code === "intended_path_unmatched")).toBe(false);
  });
});

describe("valgene valideres og ekkoes aldri", () => {
  const hostile = plantedSecrets(61).token;
  it("avviser ukjente nøkler, feil typer, tomme lister, usikre stier og for mange elementer", () => {
    const BAD = [
      { unknown: 1 },
      { intended: "src" },
      { intended: [] },
      { intended: [hostile + "/../x"] },
      { intended: ["../x"] },
      { intended: ["/abs"] },
      { intended: ["a//b"] },
      { intended: [42] },
      { intended: ["."] },
      { intended: Array.from({ length: 501 }, (_, i) => `d${i}`) },
      { licenceDecided: "reports" },
      { licenceDecided: [""] },
      { historyAccepted: "yes" },
      { dataDumpsAccepted: "yes" },
      { dataDumpsAccepted: 1 },
      null,
      [],
      "x"
    ];
    for (const options of BAD) {
      let err;
      try {
        normaliseOptions(options);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ToolError);
      expect(err.exitCode).toBe(2);
      expect(err.message).not.toContain(hostile);
    }
  });
  it("gyldige valg normaliseres (sortert, uten dubletter, uten avsluttende skråstrek)", () => {
    expect(normaliseOptions({})).toEqual({ intended: null, licenceDecided: [], historyAccepted: false, dataDumpsAccepted: false });
    expect(normaliseOptions({ intended: ["b/", "a", "b"], licenceDecided: [".", "x", "x"], historyAccepted: true })).toEqual({ intended: ["a", "b"], licenceDecided: [".", "x"], historyAccepted: true, dataDumpsAccepted: false });
    expect(normaliseOptions({ intended: null, licenceDecided: undefined })).toEqual({ intended: null, licenceDecided: [], historyAccepted: false, dataDumpsAccepted: false });
    expect(normaliseOptions({ dataDumpsAccepted: true })).toEqual({ intended: null, licenceDecided: [], historyAccepted: false, dataDumpsAccepted: true });
  });
});

describe("dommens form: sortert, avgrenset og uten hemmeligheter", () => {
  it("antall er berørte stier, eksemplene er sorterte og høyst ti", async () => {
    const files = { ...cleanFiles(), ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`keys/k${String(14 - i).padStart(2, "0")}.pem`, "x\n"])) };
    const { verdict } = await evaluateTree(files);
    const r = verdict.reasons[0];
    expect(r).toMatchObject({ code: "secret_finding", count: 15 });
    expect(r.examples).toHaveLength(10);
    expect(r.examples).toEqual([...r.examples].sort());
    expect(r.examples[0]).toBe("keys/k00.pem");
  });

  it("et funn og et hemmelighetsnavn på samme fil teller som én berørt sti", async () => {
    const { verdict } = await evaluateTree({ ...cleanFiles(), ".env": `${plantedSecrets(71).named}\n` });
    expect(verdict.reasons).toEqual([{ code: "secret_finding", severity: "FAIL", count: 1, examples: [".env"] }]);
  });

  it("renderVerdictText: lukkede koder, forklaring, redigering av eksempler og kun teknisk-kontroll-merknad", async () => {
    const { verdict } = await evaluateTree({ ...miniCrm(), "dist/x.js": "x\n" });
    const text = renderVerdictText(verdict);
    expect(text).toContain("Importgate-dom: FAIL");
    expect(text).toContain("FAIL build_output: 1");
    expect(text).toContain("WARN unknown_licence: 1");
    expect(text).toContain(GATE_REASON_TEXT.build_output);
    expect(renderVerdictText(verdict, (s) => s.toUpperCase())).toContain("eksempler: DIST");
    const pass = renderVerdictText((await evaluateTree(cleanFiles())).verdict);
    expect(pass).toContain("Importgate-dom: PASS");
    expect(pass).toContain("ingenting er importert");
    expect(renderVerdictText(evaluateGate(null))).toContain("(ukjent: inventaret er ugyldig)");
  });
});

describe("crm-import-gate main()", () => {
  it("PASS gir exit 0, FAIL 1, WARN 3, og stdout viser dommen", async () => {
    const pass = ws("main-pass");
    writeTree(pass.src, cleanFiles());
    const passFile = writeInventoryFile(pass, await inventoryOf(pass.src));
    const r0 = await run(["--inventory", passFile]);
    expect(r0.code).toBe(0);
    expect(r0.out).toContain("Importgate-dom: PASS");
    const fail = ws("main-fail");
    writeTree(fail.src, { ...cleanFiles(), ".env": "A=1\n" });
    const r1 = await run(["--inventory", writeInventoryFile(fail, await inventoryOf(fail.src))]);
    expect(r1.code).toBe(1);
    expect(r1.out).toContain("FAIL secret_finding");
    const warn = ws("main-warn");
    writeTree(warn.src, miniCrm());
    const warnFile = writeInventoryFile(warn, await inventoryOf(warn.src));
    const r3 = await run(["--inventory", warnFile]);
    expect(r3.code).toBe(3);
    expect(r3.out).toContain("WARN unknown_licence");
    const decided = await run(["--inventory", warnFile, "--licence-decided", "reports"]);
    expect(decided.code).toBe(0);
    const scoped = await run(["--inventory", warnFile, "--intended", "src"]);
    expect(scoped.code).toBe(0);
    expect(scoped.out).toContain("1 valgte stier");
  });

  it("--history-accepted avgjør versjonshistorikk-advarselen", async () => {
    const w = ws("main-history");
    writeTree(w.src, { ...cleanFiles(), ".git/config": "[core]\n" });
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    expect((await run(["--inventory", file])).code).toBe(3);
    expect((await run(["--inventory", file, "--history-accepted"])).code).toBe(0);
  });

  it("kan ikke kjøre: manglende eller ugyldige valg, uleselig eller ugyldig JSON gir exit 2 uten å ekkoe verdier", async () => {
    const w = ws("main-bad");
    realFs.writeFileSync(join(w.base, "notjson.json"), "{ not json");
    realFs.writeFileSync(join(w.base, "empty.json"), "");
    const secret = plantedSecrets(81).token;
    const ARGV = [
      [],
      ["--inventory"],
      ["--bogus", "1"],
      [secret],
      [`--${secret}`, "x"],
      ["--inventory", join(w.base, "missing.json")],
      ["--inventory", join(w.base, "notjson.json")],
      ["--inventory", join(w.base, "empty.json")],
      ["--inventory", w.base],
      ["--inventory", join(w.base, "a.json"), "--inventory", join(w.base, "b.json")],
      ["--inventory", join(w.base, "notjson.json"), "--intended", "../x"],
      ["--inventory", join(w.base, "notjson.json"), "--licence-decided", ""]
    ];
    for (const argv of ARGV) {
      const r = await run(argv);
      expect(r.code, JSON.stringify(argv)).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).not.toContain(secret);
      expect(r.err.length).toBeGreaterThan(0);
    }
    expect((await run(["--help"])).code).toBe(0);
  });

  it("ugyldig valg mot et gyldig inventar: ukjent modul i --licence-decided og usikker --intended gir exit 2", async () => {
    const w = ws("main-opts");
    writeTree(w.src, cleanFiles());
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    const secret = plantedSecrets(82).token;
    const r = await run(["--inventory", file, "--licence-decided", secret]);
    expect(r.code).toBe(2);
    expect(r.err).not.toContain(secret);
    expect((await run(["--inventory", file, "--intended", `../${secret}`])).code).toBe(2);
  });

  it("utdatamappen byttet mot en symlenke til kilden etter planleggingen: gate.json havner aldri i kilden (fiksrunde 1, F8)", async () => {
    const w = ws("main-f8");
    writeTree(w.src, cleanFiles());
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    realFs.mkdirSync(w.out(), { mode: 0o700 });
    const real = await getScanner();
    let swaps = 0;
    const scanner = {
      scanSecretSpans: real.scanSecretSpans,
      scanForSecrets: (t) => {
        swaps += 1;
        if (swaps === 1) {
          realFs.renameSync(w.out(), `${w.out()}-flyttet`);
          realFs.symlinkSync(w.src, w.out());
        }
        return real.scanForSecrets(t);
      }
    };
    const before = snapshot(w.src);
    const r = await run(["--inventory", file, "--out", w.out()], { scanner });
    expect(swaps).toBeGreaterThan(0);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("kildemappen");
    expect(snapshot(w.src)).toBe(before);
    expect(realFs.existsSync(join(w.src, "gate.json"))).toBe(false);
    expect(realFs.readdirSync(`${w.out()}-flyttet`)).toEqual([]);
  });

  it("et ugyldig inventar gir FAIL (exit 1) med inventory_invalid, ikke et unntak", async () => {
    const w = ws("main-invalid");
    writeTree(w.src, cleanFiles());
    const inv = await inventoryOf(w.src);
    inv.totals.files += 1;
    const r = await run(["--inventory", writeInventoryFile(w, inv)]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAIL inventory_invalid");
  });

  it("--out skriver gate.json (modus 0600), overskriver aldri, og nekter utdata i kilden og i repoet", async () => {
    const w = ws("main-out");
    writeTree(w.src, { ...cleanFiles(), ".env": "A=1\n" });
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    const outDir = w.out();
    const r = await run(["--inventory", file, "--out", outDir]);
    expect(r.code).toBe(1);
    const gateText = realFs.readFileSync(join(outDir, "gate.json"), "utf8");
    expect(JSON.parse(gateText)).toMatchObject({ verdict: "FAIL", tool: "jarvis-crm-import-gate" });
    expect(realFs.statSync(join(outDir, "gate.json")).mode & 0o077).toBe(0);
    const again = await run(["--inventory", file, "--out", outDir]);
    expect(again.code).toBe(2);
    expect(realFs.readFileSync(join(outDir, "gate.json"), "utf8")).toBe(gateText);
    const before = snapshot(w.src);
    const inSource = await run(["--inventory", file, "--out", join(w.src, "gate-out")]);
    expect(inSource.code).toBe(2);
    expect(inSource.err).toContain("kildemappen");
    expect(snapshot(w.src)).toBe(before);
    const inRepo = join(REPO_ROOT, "tmp-jx4a-gate-must-not-exist");
    expect((await run(["--inventory", file, "--out", inRepo])).code).toBe(2);
    expect(realFs.existsSync(inRepo)).toBe(false);
  });

  it("et håndredigert inventar med en hemmelighet i en sti: verken stdout, stderr eller gate.json viser den", async () => {
    const w = ws("main-hostile");
    writeTree(w.src, cleanFiles());
    const token = plantedSecrets(83).token;
    const inv = deepCopy(await inventoryOf(w.src));
    const f = inv.files.find((x) => x.path === "README.md");
    f.path = `docs/${token}.md`;
    f.category = "secret_candidate";
    inv.categories.doc -= 1;
    inv.categories.secret_candidate += 1;
    const file = writeInventoryFile(w, reseal(inv));
    const r = await run(["--inventory", file, "--out", w.out(), "--intended", "docs"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("secret_finding");
    expect(r.out + r.err).not.toContain(token);
    for (const { text } of readAllText(w.out())) expect(text).not.toContain(token);
  });

  it("uten skanner nekter gaten å kjøre (exit 2)", async () => {
    const w = ws("main-noscan");
    writeTree(w.src, cleanFiles());
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    const r = await run(["--inventory", file], { scanner: null });
    expect(r.code).toBe(2);
    expect(r.err).toContain("skanner");
  });

  it("uventet feil gir exit 2 med kun feiltypen", async () => {
    const w = ws("main-boom");
    writeTree(w.src, cleanFiles());
    const file = writeInventoryFile(w, await inventoryOf(w.src));
    const real = await getScanner();
    const r = await run(["--inventory", file], { scanner: { scanForSecrets: () => { throw new RangeError("details /private"); }, scanSecretSpans: real.scanSecretSpans } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("RangeError");
    expect(r.err).not.toContain("private");
  });
});

describe("--out mot kilden: gaten skriver aldri i kilden, heller ikke når beviset for kilden mangler (fiksrunde 1, F1)", () => {
  /** En liten, ren kilde med et gyldig inventar, og fem inventarer gaten ikke kan stole på (ingen pålitelig source_id). */
  const stageSource = async (label) => {
    const w = ws(label);
    writeTree(w.src, cleanFiles());
    return { w, inv: await inventoryOf(w.src) };
  };
  const brokenInventories = (inv) => {
    const swapped = deepCopy(inv);
    swapped.source_id = "0".repeat(64);
    const removed = deepCopy(inv);
    delete removed.source_id;
    return { "tomt-objekt": {}, liste: [], null: null, "endret-source_id": swapped, "fjernet-source_id": removed };
  };

  it("et ugyldig eller endret inventar og --out i kilden: exit 2 og INGEN fil (kilden er bit-for-bit uendret)", async () => {
    const { w, inv } = await stageSource("f1-invalid");
    const before = snapshot(w.src);
    for (const [name, broken] of Object.entries(brokenInventories(inv))) {
      const file = writeInventoryFile(w, broken, `broken-${name}.json`);
      for (const out of [w.src, join(w.src, "gate-out"), join(w.src, "a", "b", "c")]) {
        const r = await run(["--inventory", file, "--out", out]);
        expect(r.code, `${name} -> ${out}`).toBe(2);
        expect(r.err, name).toContain("--out kan ikke kontrolleres mot kilden");
        expect(r.out, name).toBe("");
        expect(snapshot(w.src), `${name} -> ${out}`).toBe(before);
      }
    }
  });

  it("uten pålitelig kilde-id nektes --out også utenfor kilden (ingenting skrives), mens dommen uten --out vises som før", async () => {
    const { w, inv } = await stageSource("f1-outside");
    for (const [name, broken] of Object.entries(brokenInventories(inv))) {
      const file = writeInventoryFile(w, broken, `broken-${name}.json`);
      const out = w.out(`elsewhere-${name}`);
      const r = await run(["--inventory", file, "--out", out]);
      expect(r.code, name).toBe(2);
      expect(realFs.existsSync(out), name).toBe(false);
      const noOut = await run(["--inventory", file]);
      expect(noOut.code, name).toBe(1);
      expect(noOut.out, name).toContain("FAIL inventory_invalid");
    }
  });

  it("et gyldig inventar og --out utenfor kilden virker som før (gate.json skrives, modus 0600)", async () => {
    const { w, inv } = await stageSource("f1-valid");
    const file = writeInventoryFile(w, inv);
    const out = w.out("fine");
    const r = await run(["--inventory", file, "--out", out]);
    expect(r.code).toBe(0);
    expect(JSON.parse(realFs.readFileSync(join(out, "gate.json"), "utf8"))).toMatchObject({ verdict: "PASS", inventory_content_hash: inv.content_hash });
    expect(realFs.statSync(join(out, "gate.json")).mode & 0o077).toBe(0);
  });

  it("--source: kilden oppgitt på kommandolinjen kontrolleres også for et ugyldig inventar", async () => {
    const a = await stageSource("f1-src-a");
    const bad = writeInventoryFile(a.w, {}, "bad.json");
    const before = snapshot(a.w.src);
    const inside = await run(["--inventory", bad, "--source", a.w.src, "--out", join(a.w.src, "gate-out")]);
    expect(inside.code).toBe(2);
    expect(inside.err).toContain("kildemappen");
    expect(snapshot(a.w.src)).toBe(before);
    const outside = await run(["--inventory", bad, "--source", a.w.src, "--out", a.w.out("bad-out")]);
    expect(outside.code).toBe(1);
    expect(JSON.parse(realFs.readFileSync(join(a.w.out("bad-out"), "gate.json"), "utf8"))).toMatchObject({ verdict: "FAIL", inventory_content_hash: null });
    expect(snapshot(a.w.src)).toBe(before);
  });

  it("--source: et gyldig inventar fra en ANNEN mappe kan ikke brukes til å skrive i den oppgitte kilden, og inventarets egen kilde kontrolleres fortsatt", async () => {
    const a = await stageSource("f1-foreign-a");
    const b = await stageSource("f1-foreign-b");
    const fileB = writeInventoryFile(b.w, b.inv);
    const beforeA = snapshot(a.w.src);
    const beforeB = snapshot(b.w.src);
    const intoA = await run(["--inventory", fileB, "--source", a.w.src, "--out", join(a.w.src, "gate-out")]);
    expect(intoA.code).toBe(2);
    expect(intoA.err).toContain("kildemappen");
    const intoB = await run(["--inventory", fileB, "--source", a.w.src, "--out", join(b.w.src, "gate-out")]);
    expect(intoB.code).toBe(2);
    expect(intoB.err).toContain("kildemappen");
    expect(snapshot(a.w.src)).toBe(beforeA);
    expect(snapshot(b.w.src)).toBe(beforeB);
    const fine = await run(["--inventory", fileB, "--source", a.w.src, "--out", b.w.out("fine")]);
    expect(fine.code).toBe(0);
    expect(realFs.existsSync(join(b.w.out("fine"), "gate.json"))).toBe(true);
  });

  it("--source må være en eksisterende mappe utenfor repoet: ellers exit 2, også uten --out, og ingenting skrives", async () => {
    const { w, inv } = await stageSource("f1-src-bad");
    const file = writeInventoryFile(w, inv);
    const notDir = join(w.base, "not-a-dir.txt");
    realFs.writeFileSync(notDir, "x");
    const cases = [[join(w.base, "missing"), "kildemappen kan ikke leses"], [notDir, "kilden er ikke en mappe"], [REPO_ROOT, "inne i repoet"], [join(REPO_ROOT, "ops"), "inne i repoet"]];
    for (const [source, message] of cases) {
      for (const extra of [["--out", w.out("never")], []]) {
        const r = await run(["--inventory", file, "--source", source, ...extra]);
        expect(r.code, `${source} ${extra.length}`).toBe(2);
        expect(r.err, source).toContain(message);
        expect(r.out).toBe("");
      }
    }
    expect(realFs.existsSync(w.out("never"))).toBe(false);
  });
});
