import { spawnSync } from "node:child_process";
import * as realFs from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { findDuplicateKey } from "../crm-common.mjs";
import { evaluateGate } from "../crm-import-gate.mjs";
import { validateInventory } from "../crm-inventory.mjs";
import { CLI, REPO, inventoryOf, link, makeWorkspace, miniCrm, plantedSecrets, readAllText, runCli, snapshot, writeTree } from "./helpers.mjs";

/**
 * WP-JX4a: motstanderprøver. Kilden er fiendtlig: løkker, lenker ut, enorme og patologiske filer, rare navn og tegn, ugyldig JSON og hemmeligheter i argumentene. Verktøyene skal alltid avslutte, aldri følge noe ut av kilden,
 * aldri skrive i kilden og aldri vise en verdi (kun lukkede koder og tall). Alle kjøringer er egne prosesser, slik eieren kjører dem.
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

const BS = String.fromCharCode(92);
const CP = (...c) => String.fromCodePoint(...c);
const cleanFiles = () => {
  const f = miniCrm();
  f["reports/pyproject.toml"] = f["reports/pyproject.toml"].replace("Proprietary-Custom", "MIT");
  return f;
};
/** Alt som IKKE er et vanlig tegn: kontroll-, format-, bidi-, null-bredde-, privat bruk- og linjeskilletegn (utenom linjeskift). */
const RAW_UNSAFE = /[\p{C}\p{Zl}\p{Zp}]/u;
const hasRawUnsafe = (text) => RAW_UNSAFE.test(text.replaceAll("\n", ""));
const outputsOf = (w, dirs, runs) => [...runs.map((r, i) => ({ what: `utskrift ${i}`, text: `${r.stdout}\n${r.stderr}` })), ...dirs.flatMap((d) => readAllText(w.out(d)).map((f) => ({ what: f.path, text: f.text })))];

describe("symlenker: aldri fulgt, aldri en vei ut av kilden", () => {
  it("løkker, kjeder, lenker ut av roten og til /: inventaret fullfører, teller kun ekte filer og viser ingen mål; gaten sier FAIL", () => {
    const w = ws("adv-links");
    writeTree(w.src, { ...cleanFiles(), "real/data.txt": "x\n" });
    writeTree(join(w.base, "outside"), { "hemmelig.txt": "x\n" });
    link(".", join(w.src, "loop"));
    link("b", join(w.src, "a"));
    link("a", join(w.src, "b"));
    link("self", join(w.src, "self"));
    link("/", join(w.src, "to-root"));
    link("/etc", join(w.src, "to-etc"));
    link(join(w.base, "outside"), join(w.src, "to-outside"));
    link("../../../../../../..", join(w.src, "up"));
    link("real/data.txt", join(w.src, "chain10"));
    for (let i = 1; i < 10; i += 1) link(`chain${i + 1}`, join(w.src, `chain${i}`));
    link("real/data.txt", join(w.src, "long61"));
    for (let i = 1; i < 61; i += 1) link(`long${i + 1}`, join(w.src, `long${i}`));
    const before = snapshot(w.src);
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")], { timeout: 30_000 });
    expect(inv.status, inv.stderr).toBe(0);
    const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
    expect(json.totals.files).toBe(17);
    const cls = Object.fromEntries(json.symlinks.map((s) => [s.path, s.class]));
    expect(cls.loop).toBe("inside_root");
    expect(cls.chain1).toBe("inside_root");
    expect(cls.a).toBe("unresolved");
    expect(cls.b).toBe("unresolved");
    expect(cls.self).toBe("unresolved");
    expect(["inside_root", "unresolved"]).toContain(cls.long1);
    expect(cls.long61).toBe("inside_root");
    for (const name of ["to-root", "to-etc", "to-outside", "up"]) expect(cls[name], name).toBe("outside_root");
    expect(json.totals.symlinks).toBe(json.symlinks.length);
    const text = realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8");
    expect(text).not.toContain(w.base);
    expect(text).not.toContain("/etc");
    expect(text).not.toContain("hemmelig");
    const gate = runCli(CLI.gate, ["--inventory", join(w.out("inv"), "inventory.json")], { timeout: 30_000 });
    expect(gate.status).toBe(1);
    expect(gate.stdout).toContain("FAIL symlink_out_of_root");
    expect(snapshot(w.src)).toBe(before);
  }, 120_000);

  it("kilden oppgitt som en symlenke gir byte-lik inventar som den virkelige stien", () => {
    const w = ws("adv-srclink");
    writeTree(w.src, cleanFiles());
    link(w.src, join(w.base, "srclink"));
    const a = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("a")]);
    const b = runCli(CLI.inventory, ["--source", join(w.base, "srclink"), "--out", w.out("b")]);
    expect([a.status, b.status]).toEqual([0, 0]);
    expect(Buffer.compare(realFs.readFileSync(join(w.out("a"), "inventory.json")), realFs.readFileSync(join(w.out("b"), "inventory.json")))).toBe(0);
  });

  it("utdata via en symlenke inn i kilden eller repoet nektes, og skriver ingenting", () => {
    const w = ws("adv-outlinks");
    writeTree(w.src, cleanFiles());
    link(w.src, join(w.base, "to-src"));
    link(REPO, join(w.base, "to-repo"));
    const before = snapshot(w.src);
    const repoBefore = realFs.readdirSync(REPO).sort();
    for (const out of [join(w.base, "to-src", "ut"), join(w.base, "to-src"), join(w.base, "to-repo", "tmp-jx4a-never"), join(w.base, "to-repo", "ops", "crm", "ut")]) {
      const r = runCli(CLI.inventory, ["--source", w.src, "--out", out]);
      expect(r.status, out).toBe(2);
      expect(r.stdout).toBe("");
    }
    expect(snapshot(w.src)).toBe(before);
    expect(realFs.readdirSync(REPO).sort()).toEqual(repoBefore);
  });

  it("en symlenke der inventory.json skal skrives (også uten mål) gir exit 2, og målet røres aldri", () => {
    const w = ws("adv-outfile-link");
    writeTree(w.src, cleanFiles());
    const victim = join(w.base, "offer.txt");
    realFs.writeFileSync(victim, "uendret\n");
    const out = w.out("ut");
    realFs.mkdirSync(out);
    link(victim, join(out, "inventory.json"));
    const r = runCli(CLI.inventory, ["--source", w.src, "--out", out]);
    expect(r.status).toBe(2);
    expect(realFs.readFileSync(victim, "utf8")).toBe("uendret\n");
    realFs.rmSync(join(out, "inventory.json"));
    link(join(w.base, "finnes-ikke.txt"), join(out, "inventory.json"));
    const dangling = runCli(CLI.inventory, ["--source", w.src, "--out", out]);
    expect(dangling.status).toBe(2);
    expect(realFs.existsSync(join(w.base, "finnes-ikke.txt"))).toBe(false);
  });

  it("utdatamappe som er en fil, har en fil som forelder, eller ligger i et git-arbeidstre (.git som fil) nektes", () => {
    const w = ws("adv-outbad");
    writeTree(w.src, cleanFiles());
    realFs.writeFileSync(join(w.base, "fil.txt"), "x\n");
    realFs.mkdirSync(join(w.base, "wt"));
    realFs.writeFileSync(join(w.base, "wt", ".git"), "gitdir: /finnes/ikke\n");
    for (const out of [join(w.base, "fil.txt"), join(w.base, "fil.txt", "under"), join(w.base, "wt", "ut"), join(w.base, "wt")]) {
      const r = runCli(CLI.inventory, ["--source", w.src, "--out", out]);
      expect(r.status, out).toBe(2);
      expect(r.stdout).toBe("");
    }
    expect(realFs.readFileSync(join(w.base, "fil.txt"), "utf8")).toBe("x\n");
    expect(realFs.existsSync(join(w.base, "wt", "ut"))).toBe(false);
  });

  it("kilden kan ikke være repoet, en mappe i repoet, en mappe over repoet, roten eller en fil", () => {
    const w = ws("adv-srcbad");
    const target = w.out("ut");
    for (const source of [REPO, join(REPO, "docs"), join(REPO, ".."), "/", join(REPO, "package.json"), join(w.base, "finnes-ikke")]) {
      const r = runCli(CLI.inventory, ["--source", source, "--out", target], { timeout: 30_000 });
      expect(r.status, source).toBe(2);
      expect(r.stdout).toBe("");
    }
    expect(realFs.existsSync(target)).toBe(false);
  });
});

describe("tak: avkorting er alltid eksplisitt", () => {
  it("--max-files: en bred katalog gir exit 3, truncated og gate FAIL, også når bare en liten del er ment", () => {
    const w = ws("adv-files");
    writeTree(w.src, { ...cleanFiles(), ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`wide/f${String(i).padStart(3, "0")}.txt`, `${i}\n`])) });
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv"), "--max-files", "100"]);
    expect(inv.status, inv.stderr).toBe(3);
    expect(inv.stdout).toContain("Avkortet: JA");
    expect(inv.stdout).toContain("file_count_cap");
    const file = join(w.out("inv"), "inventory.json");
    const json = JSON.parse(realFs.readFileSync(file, "utf8"));
    expect(json.truncated).toBe(true);
    expect(json.totals.files).toBeLessThanOrEqual(100);
    const gate = runCli(CLI.gate, ["--inventory", file]);
    expect(gate.status).toBe(1);
    expect(gate.stdout).toContain("FAIL inventory_truncated");
    const scoped = runCli(CLI.gate, ["--inventory", file, "--intended", "src", "--licence-decided", "reports"]);
    expect(scoped.status).toBe(1);
    expect(scoped.stdout).toContain("FAIL inventory_truncated");
    const report = runCli(CLI.report, ["--inventory", file, "--out", w.out("rep")]);
    expect(report.status).toBe(0);
    expect(realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8")).toContain("**Inventaret er AVKORTET**");
  });

  it("dyp nesting: 60 nivåer over standardtaket gir exit 3 og depth_cap; et høyere tak gir et komplett inventar", () => {
    const w = ws("adv-depth");
    const deep = Array.from({ length: 60 }, (_, i) => `d${String(i).padStart(2, "0")}`).join("/");
    writeTree(w.src, { ...cleanFiles(), [`${deep}/bunn.txt`]: "x\n" });
    const shallow = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("a")]);
    expect(shallow.status, shallow.stderr).toBe(3);
    expect(shallow.stdout).toContain("depth_cap");
    const full = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("b"), "--max-depth", "100"]);
    expect(full.status, full.stderr).toBe(0);
    const json = JSON.parse(realFs.readFileSync(join(w.out("b"), "inventory.json"), "utf8"));
    expect(json.files.some((f) => f.path.endsWith("/bunn.txt"))).toBe(true);
    expect(json.truncated).toBe(false);
  });

  it("en 1 GiB sparse-fil leses aldri (uleste byte, exit 3, raskt), og en fil akkurat på taket leses", () => {
    const w = ws("adv-huge");
    writeTree(w.src, { ...cleanFiles(), "small-at-cap.txt": "a".repeat(1000), "over-cap.txt": "b".repeat(1001) });
    const fd = realFs.openSync(join(w.src, "huge.dat"), "w");
    realFs.ftruncateSync(fd, 1024 ** 3);
    realFs.closeSync(fd);
    const started = Date.now();
    const r = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv"), "--max-file-bytes", "1000"], { timeout: 60_000 });
    expect(r.status, r.stderr).toBe(3);
    expect(Date.now() - started).toBeLessThan(30_000);
    const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
    const byPath = Object.fromEntries(json.files.map((f) => [f.path, f]));
    expect(byPath["huge.dat"]).toMatchObject({ size: 1024 ** 3, content: "unread", sha256: null, flags: ["oversize_not_read"] });
    expect(byPath["over-cap.txt"]).toMatchObject({ content: "unread", sha256: null });
    expect(byPath["small-at-cap.txt"].content).toBe("text");
    expect(json.totals.bytes_read).toBeLessThan(10_000);
    expect(json.truncation.map((t) => t.reason)).toContain("file_size_cap");
    const gate = runCli(CLI.gate, ["--inventory", join(w.out("inv"), "inventory.json")]);
    expect(gate.status).toBe(1);
    expect(gate.stdout).toContain("FAIL unreadable_file");
    expect(gate.stdout).toContain("FAIL inventory_truncated");
  }, 120_000);

  it("--max-total-bytes: filer etter at summen er nådd står som uleste (total_cap_not_read) med exit 3", () => {
    const w = ws("adv-total");
    writeTree(w.src, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.txt`, "x".repeat(400)])));
    const r = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv"), "--max-total-bytes", "1000"]);
    expect(r.status, r.stderr).toBe(3);
    const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
    expect(json.totals.bytes_read).toBeLessThanOrEqual(1000);
    expect(json.files.filter((f) => f.flags.includes("total_cap_not_read")).length).toBeGreaterThan(0);
    expect(json.truncation.map((t) => t.reason)).toContain("total_bytes_cap");
  });

  it("ugyldige tak gir exit 2 uten ekko og uten å skrive noe", () => {
    const w = ws("adv-limits");
    writeTree(w.src, cleanFiles());
    const BAD = ["0", "-1", "abc", "1e3", "0x10", " 5", "5 ", "", "99999999999999999999", "1.5", "+5", "٣"];
    for (const flag of ["--max-depth", "--max-files", "--max-file-bytes", "--max-total-bytes"]) {
      for (const value of BAD) {
        const r = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("x"), flag, value]);
        expect(r.status, `${flag} ${JSON.stringify(value)}`).toBe(2);
        expect(r.stdout).toBe("");
        if (value.length > 3) expect(r.stderr).not.toContain(value);
      }
    }
    expect(realFs.existsSync(w.out("x"))).toBe(false);
  }, 120_000);
});

describe("fiendtlige navn og innhold", () => {
  it("rare filnavn (ikke-UTF-8, kontroll-, bidi- og skilletegn, ledende bindestrek, backslash) går gjennom hele kjeden uten rå kontrolltegn i noen utdata", () => {
    const w = ws("adv-names");
    const weird = [
      "--source",
      "-rf",
      " ledende mellomrom.txt",
      "etterfølgende mellomrom .txt",
      `skråstrek${BS}bak.txt`,
      `sitat'"navn.txt`,
      `tab${CP(9)}navn.txt`,
      `nl${CP(10)}navn.txt`,
      `cr${CP(13)}navn.txt`,
      `esc${CP(0x1b)}[31mrød.txt`,
      `bel${CP(7)}.txt`,
      `del${CP(0x7f)}.txt`,
      `c1${CP(0x85)}.txt`,
      `rlo${CP(0x202e)}gpj.txt`,
      `zw${CP(0x200b)}sp.txt`,
      `ls${CP(0x2028)}ps${CP(0x2029)}.txt`,
      `bom${CP(0xfeff)}.txt`,
      `emoji-${CP(0x1f600)}.txt`,
      `nfc-${CP(0xe5)}.txt`,
      `nfd-a${CP(0x30a)}.txt`,
      "README.md",
      "readme.md",
      `${CP(0x202e)}katalog/x.txt`
    ];
    writeTree(w.src, cleanFiles());
    for (const name of weird) writeTree(join(w.src, "rare"), { [name]: "x\n" });
    const bytesDir = Buffer.from(`${join(w.src, "rare")}/`);
    realFs.writeFileSync(Buffer.concat([bytesDir, Buffer.from([0xff, 0xfe, 0x2e, 0x74, 0x78, 0x74])]), "x\n");
    realFs.writeFileSync(Buffer.concat([bytesDir, Buffer.from([0xc3, 0x28, 0x2e, 0x74, 0x78, 0x74])]), "x\n");
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")], { timeout: 60_000 });
    expect(inv.status, inv.stderr).toBe(0);
    const invFile = join(w.out("inv"), "inventory.json");
    const json = JSON.parse(realFs.readFileSync(invFile, "utf8"));
    const rare = json.files.filter((f) => f.path.startsWith("rare/") || f.path.includes("katalog/"));
    expect(rare.length).toBeGreaterThanOrEqual(weird.length);
    expect(new Set(json.files.map((f) => f.path)).size).toBe(json.files.length);
    expect(rare.filter((f) => f.flags.includes("name_invalid_utf8"))).toHaveLength(2);
    expect(rare.filter((f) => f.flags.includes("name_escaped")).length).toBeGreaterThanOrEqual(12);
    expect(json.files.some((f) => f.path.includes(`${BS}x{ff}${BS}x{fe}`))).toBe(true);
    const gate = runCli(CLI.gate, ["--inventory", invFile, "--out", w.out("gate")]);
    expect([0, 1, 3]).toContain(gate.status);
    const init = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("map"), "--init-mapping"]);
    expect(init.status, init.stderr).toBe(0);
    const rep = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep")]);
    expect(rep.status, rep.stderr).toBe(0);
    for (const { what, text } of outputsOf(w, ["inv", "gate", "map", "rep"], [inv, gate, init, rep])) expect(hasRawUnsafe(text), what).toBe(false);
  }, 120_000);

  it("ikke-UTF-8-innhold og UTF-16: hemmeligheter finnes likevel (aldri stille oversett) og lekker ikke", () => {
    const w = ws("adv-encodings");
    const t = plantedSecrets(410);
    const t2 = plantedSecrets(411);
    writeTree(w.src, {
      ...cleanFiles(),
      "gammel/latin1.txt": Buffer.concat([Buffer.from("Kunde: Bj"), Buffer.from([0xf8]), Buffer.from(`rn\nkey = ${t.token}\n`, "latin1")]),
      "gammel/utf16.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`api = ${t2.token}\n`, "utf16le")])
    });
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(inv.status, inv.stderr).toBe(0);
    const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
    const f = Object.fromEntries(json.files.map((x) => [x.path, x]));
    expect(f["gammel/latin1.txt"].flags).toContain("invalid_utf8");
    expect(f["gammel/utf16.txt"].flags).toContain("utf16_text");
    expect(json.secret_findings.map((x) => x.path)).toEqual(expect.arrayContaining(["gammel/latin1.txt", "gammel/utf16.txt"]));
    const gate = runCli(CLI.gate, ["--inventory", join(w.out("inv"), "inventory.json")]);
    expect(gate.status).toBe(1);
    for (const { what, text } of outputsOf(w, ["inv"], [inv, gate])) for (const s of [t.token, t.token.slice(4), t2.token, t2.token.slice(4)]) expect(text.includes(s), what).toBe(false);
  });

  it("NUL i en tekstfil, arkiver, kjørbare filer og filer som later som de er bilder gir unknown_binary og gate FAIL", () => {
    const cases = {
      "nul.txt": Buffer.from([0x68, 0x69, 0, 0x68, 0x69, 0x0a]),
      "arkiv.zip": Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(30, 7)]),
      "arkiv.tar.gz": Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.alloc(30, 9)]),
      "kjorbar.sh": Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(30, 1)]),
      "falsk.png": Buffer.from("dette er tekst\n"),
      "feil.jpg": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(10, 0)])
    };
    for (const [name, body] of Object.entries(cases)) {
      const dir = ws(`adv-binary-${name}`);
      writeTree(dir.src, { ...cleanFiles(), [name]: body });
      const inv = runCli(CLI.inventory, ["--source", dir.src, "--out", dir.out("inv")]);
      expect(inv.status, `${name}: ${inv.stderr}`).toBe(0);
      const gate = runCli(CLI.gate, ["--inventory", join(dir.out("inv"), "inventory.json")]);
      expect(gate.status, name).toBe(1);
      expect(gate.stdout, name).toContain("FAIL unknown_binary");
    }
  }, 120_000);

  it("patologiske filer (ReDoS-forsøk, lange linjer, millioner av linjer): verktøyene avslutter raskt med en gyldig dom", () => {
    const w = ws("adv-redos");
    writeTree(w.src, {
      ...cleanFiles(),
      "evil/mellomrom.sql": `CREATE${" ".repeat(300_000)}TABLE x (id int);\n`,
      "evil/sitater.sql": `CREATE TABLE ${'"'.repeat(200_000)}\n`,
      "evil/prikker.sql": `CREATE TABLE ${"a.".repeat(100_000)}\n`,
      "evil/ruter.js": `app.get(${"'".repeat(200_000)}\nrouter.post(${" ".repeat(200_000)}\n`,
      "evil/rute.py": `@app.route(${" ".repeat(200_000)}\n`,
      "evil/lang-linje.txt": `${"a".repeat(5_000_000)}\n`,
      "evil/mange-linjer.txt": "x\n".repeat(1_000_000),
      "evil/gjentatt.sql": "CREATE TABLE x (\n".repeat(200_000),
      "evil/openapi.yaml": `paths:\n${"  /x:\n    get: {}\n".repeat(100_000)}`,
      "evil/dyp.json": "[".repeat(100_000),
      "evil/package.json": `{"license":"${"A".repeat(2_000_000)}"}`,
      "evil/pyproject.toml": `license = "${"B".repeat(1_000_000)}"\n${"x = ".repeat(100_000)}\n`
    });
    const started = Date.now();
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")], { timeout: 100_000 });
    expect([0, 3], inv.stderr).toContain(inv.status);
    expect(Date.now() - started).toBeLessThan(90_000);
    const invFile = join(w.out("inv"), "inventory.json");
    const gate = runCli(CLI.gate, ["--inventory", invFile], { timeout: 60_000 });
    expect([0, 1, 3], gate.stderr).toContain(gate.status);
    expect(gate.stdout).not.toContain("inventory_invalid");
    const rep = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep")], { timeout: 60_000 });
    expect(rep.status, rep.stderr).toBe(0);
  }, 240_000);

  it("tabellflom: 20 000 CREATE TABLE gir candidates_cap (exit 3) og rapporten viser høyst 200 rader", () => {
    const w = ws("adv-tables");
    writeTree(w.src, { "db/migrations/flom.sql": Array.from({ length: 20_000 }, (_, i) => `CREATE TABLE t${i} (id int);`).join("\n") });
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(inv.status, inv.stderr).toBe(3);
    const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
    expect(json.truncation).toEqual([{ reason: "candidates_cap", count: 15_000 }]);
    expect(json.modules.reduce((n, m) => n + m.table_candidates.length, 0)).toBe(5000);
    const rep = runCli(CLI.report, ["--inventory", join(w.out("inv"), "inventory.json"), "--out", w.out("rep")]);
    expect(rep.status, rep.stderr).toBe(0);
    const text = realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8");
    expect(text).toContain("... og 4800 til (se inventory.json)");
    expect(text.split("\n").length).toBeLessThan(600);
  });

  it("5000 filer i én katalog går gjennom komplett (exit 0)", () => {
    const w = ws("adv-wide");
    writeTree(w.src, Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`bred/f${String(i).padStart(4, "0")}.txt`, `${i}\n`])));
    const started = Date.now();
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")], { timeout: 90_000 });
    expect(inv.status, inv.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(60_000);
    const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
    expect(json.totals.files).toBe(5000);
    expect(json.truncated).toBe(false);
  }, 120_000);

  it("fiendtlige manifester og lisensfelt: inventaret er alltid gyldig for gaten og rapporten (aldri inventory_invalid)", async () => {
    const w = ws("adv-manifests");
    writeTree(w.src, {
      "m01/package.json": JSON.stringify({ name: "m01", license: "A".repeat(1000) }),
      "m02/package.json": JSON.stringify({ name: "m02", license: { type: "MIT", url: "http://x.example" } }),
      "m03/package.json": JSON.stringify({ name: "m03", licenses: [{ type: "MIT" }, { type: "GPL-2.0" }] }),
      "m04/package.json": '{"name": "m04", "license": "MIT"',
      "m05/package.json": `${CP(0xfeff)}${JSON.stringify({ name: "m05", license: "MIT" })}`,
      "m06/package.json": `{"name":"m06","dependencies":{"__proto__":"x","express":"1"}}`,
      "m07/package.json": "[".repeat(50_000),
      "m08/package.json": JSON.stringify({ name: "m08", license: 5 }),
      "m09/package.json": JSON.stringify({ name: "m09", license: null }),
      "m10/package.json": JSON.stringify({ name: "m10", license: `MIT\n<b>x</b>${CP(0x202e)}${CP(0x200b)}` }),
      "m11/composer.json": JSON.stringify({ license: ["MIT", "Apache-2.0"] }),
      "m12/pyproject.toml": `[project]\nlicense = { text = "${"Z".repeat(2000)}" }\n`,
      "m13/pom.xml": `<project><licenses><license><name>${"N".repeat(5000)}</name></license></licenses></project>`,
      "m14/package.json": JSON.stringify({ name: "m14", license: `${"x".repeat(299)}${CP(0x1f600)}` }),
      "m15/package.json": JSON.stringify({ name: "m15", license: `MIT${BS}${BS}${BS}` })
    });
    const inv = await inventoryOf(w.src);
    expect(() => validateInventory(inv)).not.toThrow();
    const verdict = evaluateGate(inv);
    expect(verdict.reasons.map((r) => r.code)).not.toContain("inventory_invalid");
    for (const m of inv.modules) for (const f of m.licence_fields) expect(f.value.length).toBeLessThanOrEqual(400);
    const res = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(res.status, res.stderr).toBe(0);
    const rep = runCli(CLI.report, ["--inventory", join(w.out("inv"), "inventory.json"), "--out", w.out("rep")]);
    expect(rep.status, rep.stderr).toBe(0);
    expect(hasRawUnsafe(realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8"))).toBe(false);
  });

  it("FIFO og socket i kilden åpnes aldri (ingen heng): de registreres som spesialfiler og gaten sier FAIL", async () => {
    const w = ws("adv-special");
    writeTree(w.src, cleanFiles());
    expect(spawnSync("mkfifo", [join(w.src, "rør")]).status).toBe(0);
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(join(w.src, "sokkel.sock"), resolve);
    });
    try {
      const inv = await new Promise((resolve) => {
        // Egen prosess uten blokkering av testens hendelsesløkke: socketen må leve mens verktøyet kjører.
        const child = spawnSync(process.execPath, [CLI.inventory, "--source", w.src, "--out", w.out("inv")], { encoding: "utf8", timeout: 30_000 });
        resolve({ status: child.status, stderr: child.stderr });
      });
      expect(inv.status, inv.stderr).toBe(0);
      const json = JSON.parse(realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8"));
      expect(json.special_files.map((s) => s.kind).sort()).toEqual(["fifo", "socket"]);
      const gate = runCli(CLI.gate, ["--inventory", join(w.out("inv"), "inventory.json")]);
      expect(gate.status).toBe(1);
      expect(gate.stdout).toContain("FAIL unreadable_file");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("kilden i en katalog med hemmelighetslignende navn: kildens sti står aldri i noen utdata (kun sha256 av den)", () => {
    const w = ws("adv-srcname");
    const t = plantedSecrets(420);
    const src = join(w.base, t.token);
    writeTree(src, cleanFiles());
    const inv = runCli(CLI.inventory, ["--source", src, "--out", w.out("inv")]);
    expect(inv.status, inv.stderr).toBe(0);
    const gate = runCli(CLI.gate, ["--inventory", join(w.out("inv"), "inventory.json"), "--out", w.out("gate")]);
    expect(gate.status).toBe(0);
    for (const { what, text } of outputsOf(w, ["inv", "gate"], [inv, gate])) {
      expect(text.includes(t.token), what).toBe(false);
      expect(text.includes(w.base), what).toBe(false);
    }
  });
});

describe("fiendtlig JSON til importgaten og rapporten", () => {
  const BOM = CP(0xfeff);
  const CASES = {
    tom: ["", 2],
    nul: ["\0", 2],
    avkortet: ['{"schema_version": "1.0.0", ', 2],
    "dypt nøstet": ["[".repeat(300_000), 2],
    "ikke JSON": ["dette er ikke JSON", 2],
    bom: [`${BOM}{}`, 1],
    proto: ['{"__proto__": {"polluted": true}}', 1],
    liste: ["[]", 1],
    nullverdi: ["null", 1],
    tall: ["42", 1],
    tekst: ['"x"', 1],
    objekt: ["{}", 1],
    uendelig: ['{"totals": {"files": 1e999}}', 1]
  };

  it.each(Object.entries(CASES))("gaten: %s", (_name, [text, expected]) => {
    const w = ws("adv-gate-json");
    const file = join(w.base, "inventar.json");
    realFs.writeFileSync(file, text);
    const r = runCli(CLI.gate, ["--inventory", file], { timeout: 30_000 });
    expect(r.status, r.stderr + r.stdout).toBe(expected);
    if (expected === 1) expect(r.stdout).toContain("FAIL inventory_invalid");
    else expect(r.stdout).toBe("");
    const rep = runCli(CLI.report, ["--inventory", file, "--out", w.out("rep")], { timeout: 30_000 });
    expect(rep.status).toBe(2);
    expect(realFs.existsSync(w.out("rep"))).toBe(false);
  });

  it("en mappe, en FIFO og en for stor fil som inventar gir exit 2 uten å lese eller henge", () => {
    const w = ws("adv-gate-nonfile");
    expect(spawnSync("mkfifo", [join(w.base, "rør.json")]).status).toBe(0);
    const big = join(w.base, "stor.json");
    const fd = realFs.openSync(big, "w");
    realFs.ftruncateSync(fd, 300 * 1024 * 1024);
    realFs.closeSync(fd);
    for (const input of [w.base, join(w.base, "rør.json"), big, join(w.base, "finnes-ikke.json")]) {
      for (const script of [CLI.gate, CLI.report]) {
        const args = script === CLI.gate ? ["--inventory", input] : ["--inventory", input, "--out", w.out("ut")];
        const r = runCli(script, args, { timeout: 30_000 });
        expect(r.status, `${script} ${input}`).toBe(2);
      }
    }
    expect(realFs.existsSync(w.out("ut"))).toBe(false);
  });

  it("mapping.json: en innledende BOM tåles (håndredigert i en Windows-editor), mens ugyldig JSON, dyp nøsting og en mappe avvises med exit 2", () => {
    const w = ws("adv-map-json");
    writeTree(w.src, cleanFiles());
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(inv.status).toBe(0);
    const invFile = join(w.out("inv"), "inventory.json");
    const init = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("map"), "--init-mapping"]);
    expect(init.status).toBe(0);
    const text = realFs.readFileSync(join(w.out("map"), "mapping.json"), "utf8");
    const withBom = join(w.base, "bom.json");
    realFs.writeFileSync(withBom, BOM + text);
    expect(runCli(CLI.report, ["--inventory", invFile, "--out", w.out("r1"), "--mapping", withBom]).status).toBe(0);
    const BAD = { avkortet: text.slice(0, text.length - 5), nested: "[".repeat(300_000), tom: "", "doble BOM": BOM + BOM + text };
    for (const [name, body] of Object.entries(BAD)) {
      const file = join(w.base, `bad-${name.replaceAll(" ", "-")}.json`);
      realFs.writeFileSync(file, body);
      const r = runCli(CLI.report, ["--inventory", invFile, "--out", w.out(`bad-${name.replaceAll(" ", "-")}`), "--mapping", file]);
      expect(r.status, name).toBe(2);
    }
    expect(runCli(CLI.report, ["--inventory", invFile, "--out", w.out("r2"), "--mapping", w.base]).status).toBe(2);
    expect(realFs.existsSync(w.out("r2"))).toBe(false);
  });
});

describe("duplikate JSON-nøkler avvises i inventory.json og mapping.json (fiksrunde 1, F6c)", () => {
  const BOM = CP(0xfeff);
  const MESSAGE = (what, line) => `${what} har en duplikat nøkkel (linje ${line}): hver nøkkel kan kun stå én gang i et objekt\n`;

  it("findDuplicateKey: en gjentatt nøkkel i samme objekt gir linjenummeret, på alle nivåer, i objekter i lister og når nøkkelen er skrevet med escape", () => {
    expect(findDuplicateKey('{"a":1,"a":2}')).toBe(1);
    expect(findDuplicateKey(["{", '  "a": 1,', '  "b": {', '    "c": 1,', '    "c": 2', "  }", "}"].join("\n"))).toBe(5);
    expect(findDuplicateKey(["{", '"a":1,', '"b":2,', '"c":3,', '"b":4}'].join("\r\n"))).toBe(5);
    const DUPLICATES = [
      '{"l":[{"x":1},{"y":2,"y":3}]}',
      '{"a":{"b":1},"a":{"b":2}}',
      '{"a":[1,2],"b":{"c":null},"a":3}',
      '{"x":{"y":{"z":1,"z":2}}}',
      '{"a":[{"b":1}],"a":2}',
      '{"a":"}","a":1}',
      '{"a":"x\\"}","a":1}',
      '{"a":"x\\\\","a":1}',
      '{"a":1,"\\u0061":2}',
      '{"a/b":1,"a\\/b":2}',
      '{"\\"":1,"\\"":2}',
      '{"":1,"":2}',
      '{"__proto__":1,"__proto__":2}',
      `${BOM}{"a":1,"a":2}`
    ];
    for (const text of DUPLICATES) expect(findDuplicateKey(text), text).toBe(1);
  });

  it("findDuplicateKey: samme nøkkel i ulike objekter, verdier som ligner nøkler og tegnsetting inne i tekst er ikke duplikater", () => {
    const FINE = [
      '{"a":1,"b":{"a":2}}',
      '[{"a":1},{"a":2}]',
      '{"l":[{"a":1},{"a":2}],"m":[{"a":3}]}',
      '{"a":"a","b":["a","a"],"c":"c","d":{"d":"d"}}',
      '{"a":"x\\"}","b":1}',
      '{"a":"x\\\\","b":1}',
      '{"a":"}{][,:","b":"\\"","c":"\\\\\\""}',
      JSON.stringify({ "a,b": 1, "{": 2, "}": 3, "[": 4, "]": 5, ":": 6, '"': 7, "\\": 8, '\\"': 9, "x\\": 10, "": 11, "a ": 12, A: 13, a: 14 }),
      '{"a":1,"a ":2,"\\u0061b":3}',
      '{"__proto__":1,"constructor":2,"toString":3,"hasOwnProperty":4}',
      `{"a":"${CP(0x2028)}","b":1}`,
      "[]",
      "{}",
      "[[],[[]]]",
      "null",
      "42",
      '"x"',
      '["a","a"]',
      '["b","b","b"]',
      '{"l":["x","x","x"]}',
      '{"b":{"a":2},"a":1}',
      "[1,1]",
      '{"a":{},"b":[]}',
      ""
    ];
    for (const text of FINE) expect(findDuplicateKey(text), text).toBeNull();
  });

  it("findDuplicateKey: linjenummeret teller kun linjeskift utenfor tekst, og feilformet tekst gir aldri unntak eller evig løkke", () => {
    expect(findDuplicateKey(`{\n"a":"${CP(0x2028)}x",\n"a":1}`)).toBe(3);
    expect(findDuplicateKey('{\n\n\n"a":1,\n"b":{\n"x":1},\n"a":2}')).toBe(7);
    for (const text of ['{"a', '{"a":1,"a', '"\\', '{"a":"\\u00', "{", "}}}", ",,,", '{"a":1,', '{"a"', '[{"a":1},{"a":1', "\0", '{"a":"\\', ']"a"', '{"a\\', '{["a"', '{}"a"', '{"x":{}"a","a"', ',"a"']) {
      expect(() => findDuplicateKey(text), JSON.stringify(text)).not.toThrow();
      const found = findDuplicateKey(text);
      expect(found === null || Number.isInteger(found), JSON.stringify(text)).toBe(true);
    }
  });

  it("findDuplicateKey: 100 000 nivåer dyp nøsting gir ingen stakkoverflyt (ingen rekursjon), og en duplikat helt nederst finnes", () => {
    const N = 100_000;
    expect(findDuplicateKey("[".repeat(N) + "]".repeat(N))).toBeNull();
    expect(findDuplicateKey('{"a":'.repeat(N) + "1" + "}".repeat(N))).toBeNull();
    expect(findDuplicateKey('{"a":'.repeat(N) + '{"b":1,"b":2}' + "}".repeat(N))).toBe(1);
  });

  it("findDuplicateKey: kostnaden er lineær (200 000 ulike nøkler i ett objekt, og en duplikat helt til slutt)", () => {
    const keys = Array.from({ length: 200_000 }, (_, i) => `"k${i}":${i}`);
    const text = `{${keys.join(",\n")}}`;
    const t0 = performance.now();
    expect(findDuplicateKey(text)).toBeNull();
    expect(findDuplicateKey(`${text.slice(0, -1)},\n"k0":1}`)).toBe(200_001);
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it("gate og rapport: et inventar med en gjentatt nøkkel avvises med exit 2 og linjenummer, også med BOM, og ingenting skrives; uten gjentakelsen er det uendret", () => {
    const w = ws("adv-dup-inv");
    writeTree(w.src, cleanFiles());
    expect(runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]).status).toBe(0);
    const text = realFs.readFileSync(join(w.out("inv"), "inventory.json"), "utf8");
    const line = '  "truncated": false,\n';
    expect(text.split(line)).toHaveLength(2);
    const dup = text.replace(line, `${line}${line}`);
    const at = dup.slice(0, dup.indexOf(line)).split("\n").length + 1;
    const good = join(w.base, "good.json");
    realFs.writeFileSync(good, text);
    expect(runCli(CLI.gate, ["--inventory", good]).status).toBe(0);
    expect(runCli(CLI.report, ["--inventory", good, "--out", w.out("rep-good")]).status).toBe(0);
    for (const [name, body] of [["dup", dup], ["dup-bom", BOM + dup]]) {
      const file = join(w.base, `${name}.json`);
      realFs.writeFileSync(file, body);
      const gate = runCli(CLI.gate, ["--inventory", file, "--out", w.out(`gate-${name}`)]);
      expect(gate.status, name).toBe(2);
      expect(gate.stderr).toBe(MESSAGE("inventaret", at));
      expect(gate.stdout).toBe("");
      expect(realFs.existsSync(w.out(`gate-${name}`))).toBe(false);
      const rep = runCli(CLI.report, ["--inventory", file, "--out", w.out(`rep-${name}`)]);
      expect(rep.status, name).toBe(2);
      expect(rep.stderr).toBe(MESSAGE("inventaret", at));
      expect(realFs.existsSync(w.out(`rep-${name}`))).toBe(false);
    }
  });

  it("rapporten: en mapping.json med en gjentatt nøkkel avvises med exit 2 (siste verdi vinner aldri i det stille), og nøkkelen står ikke i meldingen", () => {
    const w = ws("adv-dup-map");
    writeTree(w.src, cleanFiles());
    expect(runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]).status).toBe(0);
    const invFile = join(w.out("inv"), "inventory.json");
    expect(runCli(CLI.report, ["--inventory", invFile, "--out", w.out("map"), "--init-mapping"]).status).toBe(0);
    const base = JSON.parse(realFs.readFileSync(join(w.out("map"), "mapping.json"), "utf8"));
    const init = JSON.stringify(base.modules["."]);
    const first = JSON.stringify({ decision: "reject", target_component: null, reason_code: "out_of_scope", risk: null, note: "FORSTE", owner_approval: "avvist av eieren" });
    const hash = JSON.stringify(base.inventory_content_hash);
    const wrap = (modules) => `{"schema_version":"1.0.0","inventory_content_hash":${hash},"modules":{${modules}}}`;
    const secretKey = plantedSecrets(171).token;
    const CASES = {
      "modul-id gjentatt": wrap(`".":${init},"reports":${first},"reports":${init}`),
      "modul-id gjentatt med escape": wrap(`".":${init},"\\u002e":${init}`),
      "felt gjentatt": wrap(`".":{"decision":"reject","decision":"undecided","target_component":null,"reason_code":null,"risk":null,"note":"","owner_approval":""}`),
      "toppnivå gjentatt": `{"schema_version":"1.0.0","schema_version":"1.0.0","inventory_content_hash":${hash},"modules":{}}`,
      "nøkkel som ligner en hemmelighet": wrap(`${JSON.stringify(secretKey)}:${init},${JSON.stringify(secretKey)}:${init}`)
    };
    const control = join(w.base, "kontroll.json");
    realFs.writeFileSync(control, wrap(`".":${init},"reports":${first}`));
    const ok = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep-ok"), "--mapping", control]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(realFs.readFileSync(join(w.out("rep-ok"), "report.md"), "utf8")).toContain("FORSTE");
    for (const [name, body] of Object.entries(CASES)) {
      for (const [label, content] of [["", body], [" med BOM", BOM + body]]) {
        const file = join(w.base, `dup-${name.replaceAll(" ", "-")}${label.replaceAll(" ", "-")}.json`);
        realFs.writeFileSync(file, content);
        const out = w.out(`rep-${name.replaceAll(" ", "-")}${label.replaceAll(" ", "-")}`);
        const r = runCli(CLI.report, ["--inventory", invFile, "--out", out, "--mapping", file]);
        expect(r.status, name + label).toBe(2);
        expect(r.stderr, name + label).toBe(MESSAGE("mapping.json", 1));
        expect(r.stdout).toBe("");
        expect(r.stderr.includes(secretKey.slice(4))).toBe(false);
        expect(realFs.existsSync(out)).toBe(false);
      }
    }
  });
});

describe("utskriften er full (fiksrunde 1, I4)", () => {
  /** Kjører et verktøy med stdout til /dev/full (Linux): hver skriving gir ENOSPC som en feilhendelse på strømmen. */
  const withFullStdout = (script, args) => {
    const fd = realFs.openSync("/dev/full", "w");
    try {
      const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: ["ignore", fd, "pipe"], timeout: 60_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8" } });
      return { status: r.status, stderr: r.stderr ?? "" };
    } finally {
      realFs.closeSync(fd);
    }
  };

  it("gate, inventar og rapport gir en lukket melding og exit 1 når stdout er full, aldri et rått stakkspor", () => {
    const w = ws("adv-fullstdout");
    writeTree(w.src, cleanFiles());
    expect(runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]).status).toBe(0);
    const invFile = join(w.out("inv"), "inventory.json");
    const RUNS = [
      [CLI.gate, ["--inventory", invFile]],
      [CLI.inventory, ["--source", w.src, "--out", w.out("inv2")]],
      [CLI.report, ["--inventory", invFile, "--out", w.out("rep")]]
    ];
    for (const [script, args] of RUNS) {
      const r = withFullStdout(script, args);
      expect(r.status, script).toBe(1);
      expect(r.stderr, script).toBe("kan ikke skrive til utskriften (ENOSPC)\n");
    }
    // filene ble skrevet hele før utskriften feilet (verktøyene skriver filen først og melder etterpå)
    expect(JSON.parse(realFs.readFileSync(join(w.out("inv2"), "inventory.json"), "utf8")).tool).toBe("jarvis-crm-inventory");
    expect(realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8").length).toBeGreaterThan(500);
  });

  it("en vanlig kjøring (stdout er et rør) er uendret: ingen melding, riktig exit", () => {
    const w = ws("adv-pipedstdout");
    writeTree(w.src, cleanFiles());
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(inv.status).toBe(0);
    expect(inv.stderr).toBe("");
    const gate = runCli(CLI.gate, ["--inventory", join(w.out("inv"), "inventory.json")]);
    expect(gate.status).toBe(0);
    expect(gate.stderr).toBe("");
    expect(gate.stdout).toContain("Importgate-dom: PASS");
  });
});

describe("argumenter: ingen verdi ekkoes, og relative stier virker", () => {
  it("hemmelighetslignende argumenter og stier står aldri i stdout eller stderr", () => {
    const w = ws("adv-argv");
    writeTree(w.src, cleanFiles());
    const base = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(base.status).toBe(0);
    const invFile = join(w.out("inv"), "inventory.json");
    const t = plantedSecrets(430).token;
    const RUNS = [
      [CLI.inventory, ["--source", join(w.base, t), "--out", w.out("a")]],
      [CLI.inventory, ["--source", w.src, "--out", join(w.out("b"), t), "--max-depth", t]],
      [CLI.inventory, ["--source", w.src, t]],
      [CLI.inventory, [`--${t}`]],
      [CLI.gate, ["--inventory", join(w.base, `${t}.json`)]],
      [CLI.gate, ["--inventory", invFile, "--intended", t]],
      [CLI.gate, ["--inventory", invFile, "--intended", `${t}/${t}`]],
      [CLI.gate, ["--inventory", invFile, "--licence-decided", t]],
      [CLI.gate, ["--inventory", invFile, t]],
      [CLI.report, ["--inventory", invFile, "--out", w.out("c"), "--mapping", join(w.base, t)]],
      [CLI.report, ["--inventory", invFile, "--out", w.out("d"), "--intended", t]],
      [CLI.report, ["--inventory", invFile, "--out", w.out("e"), "--licence-decided", t]],
      [CLI.report, ["--inventory", invFile, "--out", join(w.src, t)]]
    ];
    for (const [script, args] of RUNS) {
      const r = runCli(script, args, { timeout: 30_000 });
      expect(r.stdout + r.stderr, `${script} ${args.join(" ")}`).not.toContain(t);
      expect([0, 1, 2, 3]).toContain(r.status);
    }
    // Kun «d» (en gyldig, men uten treff på --intended) gir en rapport; alle de andre er nektet uten utdata. Rapporten viser ikke verdien.
    for (const d of ["a", "b", "c", "e"]) expect(realFs.existsSync(w.out(d)), d).toBe(false);
    const files = readAllText(w.out("d"));
    expect(files.map((f) => f.path.slice(w.base.length + 1))).toEqual(["d/report.md"]);
    for (const f of files) expect(f.text).not.toContain(t);
    expect(files[0].text).toContain("intended\\_path\\_unmatched");
  }, 120_000);

  it("relative stier og en annen arbeidskatalog virker, og --help gir bruksteksten med exit 0 på alle tre", () => {
    const w = ws("adv-relative");
    writeTree(w.src, cleanFiles());
    const r = runCli(CLI.inventory, ["--source", "src-crm", "--out", "ut-rel/inv"], { cwd: w.base });
    expect(r.status, r.stderr).toBe(0);
    expect(realFs.existsSync(join(w.base, "ut-rel", "inv", "inventory.json"))).toBe(true);
    const g = runCli(CLI.gate, ["--inventory", "ut-rel/inv/inventory.json", "--out", "ut-rel/gate"], { cwd: w.base });
    expect(g.status, g.stdout + g.stderr).toBe(0);
    const rep = runCli(CLI.report, ["--inventory", "ut-rel/inv/inventory.json", "--out", "ut-rel/rep"], { cwd: w.base });
    expect(rep.status, rep.stderr).toBe(0);
    const inSource = runCli(CLI.gate, ["--inventory", "ut-rel/inv/inventory.json", "--out", "src-crm/gate"], { cwd: w.base });
    expect(inSource.status).toBe(2);
    for (const script of Object.values(CLI)) {
      const h = runCli(script, ["--help"]);
      expect(h.status).toBe(0);
      expect(h.stdout).toContain("bruk: node ops/crm/");
      expect(h.stderr).toBe("");
    }
  });
});
