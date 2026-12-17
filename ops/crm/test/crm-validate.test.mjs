import { spawnSync } from "node:child_process";
import * as realFs from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ToolError, ensureOutputDir, planOutput, planSource, replanOutput, repoRootsOf, sha256Hex, writeNewFile, REPO_ROOT } from "../crm-common.mjs";
import { InventoryError, main, validateInventory } from "../crm-inventory.mjs";
import { captureIo, deepCopy, getScanner, inventoryOf, link, makeWorkspace, miniCrm, plantedSecrets, reseal, snapshot, writeTree } from "./helpers.mjs";

/**
 * WP-JX4a: inventaret er UBETRODD inndata for importgaten og rapporten (det kan være redigert for hånd), kilde og utdatamappe valideres FØR noe skrives, og kommandolinjen feiler lukket.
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
const codeOf = (fn) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ToolError ? e.code : `other:${e?.name}`;
  }
  return "no-throw";
};

describe("validateInventory: strengt mot lukkede lister, tellere og innholdshash", () => {
  let base;
  beforeAll(async () => {
    const w = ws("validate-base");
    // To store, ufarlige filer (fiksrunde 1, F2): `docs/big.md` har hash, og `export/contacts.csv` (datadump) har ingen, selv om den er over 4096 byte.
    const filler = "lorem ipsum dolor sit amet\n".repeat(200);
    writeTree(w.src, { ...miniCrm(), "node_modules/dep/x.js": "x\n", "tok.txt": `${plantedSecrets(21).token}\n`, ".env": "A=1\n", "package-lock.json": "{}\n", "docs/big.md": filler, "export/contacts.csv": filler });
    link("README.md", join(w.src, "alias.md"));
    expect(spawnSync("mkfifo", [join(w.src, "pipe")]).status).toBe(0);
    base = await inventoryOf(w.src, {}, {
      openSync: (p, f) => {
        if (Buffer.from(p).toString("utf8").endsWith("/docs/guide.md")) throw Object.assign(new Error("x"), { code: "EACCES" });
        return realFs.openSync(p, f);
      }
    });
    // en avkortet variant gir en truncation-liste å mutere
    base = reseal({ ...deepCopy(base), truncated: true, truncation: [{ reason: "depth_cap", count: 2 }] });
  });

  it("det uendrede inventaret er gyldig, også etter en runde gjennom JSON og med omrokkerte nøkler", () => {
    expect(validateInventory(base)).toBe(base);
    const roundTrip = JSON.parse(JSON.stringify(base));
    expect(validateInventory(roundTrip)).toBe(roundTrip);
    const shuffled = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(base).reverse())));
    expect(() => validateInventory(shuffled)).not.toThrow();
    expect(base.symlinks.length).toBeGreaterThan(0);
    expect(base.pruned_dirs.length).toBeGreaterThan(0);
    expect(base.special_files.length).toBeGreaterThan(0);
    expect(base.unreadable.length).toBeGreaterThan(0);
    expect(base.secret_findings.length).toBeGreaterThan(0);
  });

  const MUTATIONS = [
    ["tool", (i) => { i.tool = "other"; }],
    ["schema_version", (i) => { i.schema_version = "9.9.9"; }],
    ["ekstra toppnøkkel", (i) => { i.extra = 1; }],
    ["manglende nøkkel", (i) => { delete i.files; }],
    ["source_id ikke hex", (i) => { i.source_id = "abc"; }],
    ["limits ekstra nøkkel", (i) => { i.limits.extra = 1; }],
    ["limits null", (i) => { i.limits.max_depth = 0; }],
    ["truncated ikke boolsk", (i) => { i.truncated = "no"; }],
    ["truncated uten årsak", (i) => { i.truncation = []; }],
    ["truncation ukjent årsak", (i) => { i.truncation[0].reason = "weird_cap"; }],
    ["truncation duplikat", (i) => { i.truncation.push({ ...i.truncation[0] }); }],
    ["truncation telling 0", (i) => { i.truncation[0].count = 0; }],
    ["totals.files", (i) => { i.totals.files += 1; }],
    ["totals.bytes", (i) => { i.totals.bytes += 1; }],
    ["totals.unscanned", (i) => { i.totals.unscanned += 1; }],
    ["totals.findings", (i) => { i.totals.findings += 1; }],
    ["totals ekstra nøkkel", (i) => { i.totals.extra = 1; }],
    ["categories mangler nøkkel", (i) => { delete i.categories.unknown; }],
    ["categories stemmer ikke", (i) => { i.categories.source += 1; }],
    ["sti med ..", (i) => { i.files[0].path = "../x"; }],
    ["absolutt sti", (i) => { i.files[0].path = "/etc/passwd"; }],
    ["sti med linjeskift", (i) => { i.files[0].path = "a\nb"; }],
    ["sti med bidi", (i) => { i.files[0].path = `a${String.fromCodePoint(0x202e)}b`; }],
    ["negativ størrelse", (i) => { i.files[0].size = -1; }],
    ["ukjent kategori", (i) => { i.files[0].category = "weird"; }],
    ["ukjent innholdsklasse", (i) => { i.files[0].content = "weird"; }],
    ["ukjent modul på fil", (i) => { i.files[0].module = "no/such"; }],
    ["ukjent flagg", (i) => { i.files[0].flags = ["weird"]; }],
    ["duplikat flagg", (i) => { i.files[0].flags = ["empty", "empty"]; }],
    ["sha256 ikke hex", (i) => { i.files[0].sha256 = "zz"; }],
    ["sha256 mangler uten grunn", (i) => { const f = i.files.find((x) => x.sha256 !== null); f.sha256 = null; }],
    ["sha256 på tilbakeholdt fil", (i) => { const f = i.files.find((x) => x.flags.includes("sha256_withheld")); f.sha256 = "0".repeat(64); }],
    // Fiksrunde 1, F2: en liten fil og en datadump skal aldri ha hash, heller ikke når flagget er fjernet (da er det eneste som avviser dem størrelses- og kategorikontrollen).
    ["sha256 på liten fil (flagget fjernet)", (i) => { const f = i.files.find((x) => x.path === "README.md"); f.sha256 = "0".repeat(64); f.flags = f.flags.filter((x) => x !== "sha256_withheld"); }],
    ["sha256 på datadump over 4096 byte (flagget fjernet)", (i) => { const f = i.files.find((x) => x.path === "export/contacts.csv"); f.sha256 = "0".repeat(64); f.flags = f.flags.filter((x) => x !== "sha256_withheld"); }],
    ["fil med ekstra nøkkel", (i) => { i.files[0].extra = 1; }],
    ["symlenke ukjent klasse", (i) => { i.symlinks[0].class = "weird"; }],
    ["symlenke ukjent modul", (i) => { i.symlinks[0].module = "no/such"; }],
    ["avgrenset katalog ukjent type", (i) => { i.pruned_dirs[0].kind = "weird"; }],
    ["spesialfil ukjent type", (i) => { i.special_files[0].kind = "weird"; }],
    ["ulesbar med fri feiltekst", (i) => { i.unreadable[0].error = "EACCES /etc/passwd"; }],
    ["ulesbar ukjent type", (i) => { i.unreadable[0].kind = "weird"; }],
    ["funn med negativ linje", (i) => { i.secret_findings[0].line = -1; }],
    ["funn med stor-bokstav-type", (i) => { i.secret_findings[0].kind = "GitHub Token"; }],
    ["funn på ukjent sti med linje", (i) => { i.secret_findings[0].path = "no/such/file"; i.secret_findings[0].line = 3; }],
    ["duplikat modul-id", (i) => { i.modules.push({ ...i.modules[0] }); }],
    ["modul ukjent lisensstatus", (i) => { i.modules[0].licence_status = "weird"; }],
    ["modul ukjent språk", (i) => { i.modules[0].languages = { klingon: 1 }; }],
    ["modul ukjent rammeverk", (i) => { i.modules[0].frameworks = ["weird"]; }],
    ["modul manifest telling 0", (i) => { i.modules[0].manifests = [{ name: "package.json", count: 0 }]; }],
    ["modul lisensverdi med kontrolltegn", (i) => { i.modules[0].licence_fields = [{ manifest: "package.json", value: "a\nb" }]; }],
    ["modul tabellkandidat linje 0", (i) => { i.modules[0].table_candidates = [{ name: "t", path: "a.sql", line: 0 }]; }],
    ["modul API-fil usikker sti", (i) => { i.modules[0].api_definition_files = ["../x.yaml"]; }],
    ["modul filtelling", (i) => { i.modules[0].files += 1; }],
    ["modul ekstra nøkkel", (i) => { i.modules[0].extra = 1; }],
    ["not_analysed ukjent kode", (i) => { i.not_analysed.push("weird"); }],
    ["not_analysed duplikat", (i) => { i.not_analysed.push(i.not_analysed[0]); }],
    // samme antall felt, men ett navn byttet: kun et krav om at ALLE navnene er til stede fanger dette (ingen senere kontroll ser etter feltet)
    ["limits: nøkkel byttet navn (samme antall felt)", (i) => { i.limits.max_findingz = i.limits.max_findings; delete i.limits.max_findings; }],
    ["totals: nøkkel byttet navn (samme antall felt)", (i) => { i.totals.bytes_readz = i.totals.bytes_read; delete i.totals.bytes_read; }],
    ["symlenke: module byttet navn (samme antall felt)", (i) => { i.symlinks[0].modulez = i.symlinks[0].module; delete i.symlinks[0].module; }],
    ["avgrenset katalog: module byttet navn (samme antall felt)", (i) => { i.pruned_dirs[0].modulez = i.pruned_dirs[0].module; delete i.pruned_dirs[0].module; }]
  ];
  it.each(MUTATIONS)("avvises (innholdshash regnet ut på nytt): %s", (_name, mutate) => {
    const copy = deepCopy(base);
    mutate(copy);
    expect(codeOf(() => validateInventory(reseal(copy)))).toBe("inventory_invalid");
  });

  it("en endring uten ny hash avvises som endret etter at det ble laget (også en harmløs en)", () => {
    const copy = deepCopy(base);
    copy.not_analysed.reverse();
    let err;
    try {
      validateInventory(copy);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InventoryError);
    expect(err.message).toContain("content_hash");
    const c2 = deepCopy(base);
    c2.files[0].size += 0;
    c2.modules[0].bytes += 1;
    expect(codeOf(() => validateInventory(c2))).toBe("inventory_invalid");
  });

  it("ikke-objekter avvises uten andre feil", () => {
    for (const v of [null, undefined, 1, "x", true, [], [1], () => 1]) expect(codeOf(() => validateInventory(v))).toBe("inventory_invalid");
  });

  it("feilmeldinger har kun feltstier, aldri verdier", () => {
    const copy = deepCopy(base);
    const secret = plantedSecrets(22).token;
    copy.files[0].path = `../${secret}`;
    try {
      validateInventory(reseal(copy));
      expect.unreachable();
    } catch (e) {
      expect(e.message).not.toContain(secret);
    }
  });

  it("fuzz: tilfeldige strukturendringer gir enten gyldig eller InventoryError, aldri et annet unntak", () => {
    let x = 12345;
    const rnd = (n) => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return x % n;
    };
    const paths = [];
    const walk = (v, p) => {
      if (v !== null && typeof v === "object") for (const k of Object.keys(v)) { paths.push([...p, k]); walk(v[k], [...p, k]); }
    };
    walk(base, []);
    const JUNK = [null, 0, -1, 1.5, "", "x", "../x", [], {}, true, "a\nb", 2 ** 53, "x".repeat(5000), JSON.parse('{"__proto__": 1}'), [null], [{}], { a: 1 }, "sha256:" + "0".repeat(64)];
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 600; i += 1) {
      const copy = deepCopy(base);
      const p = paths[rnd(paths.length)];
      let target = copy;
      for (const k of p.slice(0, -1)) target = target[k];
      const junk = JUNK[rnd(JUNK.length)];
      if (rnd(5) === 0) delete target[p[p.length - 1]];
      else target[p[p.length - 1]] = junk;
      const candidate = rnd(2) === 0 ? reseal(copy) : copy;
      try {
        validateInventory(candidate);
        accepted += 1;
      } catch (e) {
        expect(e).toBeInstanceOf(InventoryError);
        rejected += 1;
      }
    }
    expect(rejected).toBeGreaterThan(300);
    expect(accepted + rejected).toBe(600);
  });
});

describe("planSource: kilden må ligge utenfor repoet", () => {
  it("godtar en katalog utenfor repoet og avviser alt annet med lukkede koder", () => {
    const w = ws("plan-source");
    const repo = join(w.base, "fake-repo");
    realFs.mkdirSync(join(repo, ".git"), { recursive: true });
    realFs.mkdirSync(join(repo, "inside"), { recursive: true });
    writeTree(w.src, { "a.txt": "a\n" });
    expect(planSource(w.src, repo)).toBe(realFs.realpathSync(w.src));
    expect(codeOf(() => planSource(join(w.base, "missing"), repo))).toBe("source_unreadable");
    expect(codeOf(() => planSource(join(w.src, "a.txt"), repo))).toBe("source_not_directory");
    expect(codeOf(() => planSource(repo, repo))).toBe("source_in_repo");
    expect(codeOf(() => planSource(join(repo, "inside"), repo))).toBe("source_in_repo");
    expect(codeOf(() => planSource(w.base, repo))).toBe("source_contains_repo");
    link(repo, join(w.base, "alias-to-repo"));
    expect(codeOf(() => planSource(join(w.base, "alias-to-repo"), repo))).toBe("source_in_repo");
    expect(codeOf(() => planSource("", repo))).toBe("usage");
    expect(codeOf(() => planSource(`${w.src}${String.fromCharCode(0)}x`, repo))).toBe("usage");
    expect(codeOf(() => planSource(undefined, repo))).toBe("usage");
  });

  it("et git-arbeidstre peker på hovedutsjekken, som også er forbudt som kilde", () => {
    const w = ws("plan-worktree");
    const main = join(w.base, "main-checkout");
    realFs.mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    realFs.mkdirSync(join(main, "docs"), { recursive: true });
    const wt = join(w.base, "wt");
    realFs.mkdirSync(wt);
    realFs.writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    expect(repoRootsOf(wt).sort()).toEqual([realFs.realpathSync(main), realFs.realpathSync(wt)].sort());
    expect(codeOf(() => planSource(join(main, "docs"), wt))).toBe("source_in_repo");
    expect(codeOf(() => planSource(main, wt))).toBe("source_in_repo");
  });
});

describe("planOutput: utdata aldri i kilden, repoet eller et git-arbeidstre", () => {
  it("nekter inne i kilden (sti og symlenke), i repoet og i andre git-arbeidstrær; godtar ellers uten å opprette noe", () => {
    const w = ws("plan-output");
    const repo = join(w.base, "fake-repo");
    realFs.mkdirSync(join(repo, ".git"), { recursive: true });
    writeTree(w.src, { "a.txt": "a\n" });
    const sourceReal = realFs.realpathSync(w.src);
    const ctx = { sourceReal, repoRoot: repo };
    expect(codeOf(() => planOutput(w.src, ctx))).toBe("output_inside_source");
    expect(codeOf(() => planOutput(join(w.src, "new", "deeper"), ctx))).toBe("output_inside_source");
    link(w.src, join(w.base, "alias-to-src"));
    expect(codeOf(() => planOutput(join(w.base, "alias-to-src", "out"), ctx))).toBe("output_inside_source");
    expect(codeOf(() => planOutput(join(repo, "out"), ctx))).toBe("output_in_repo");
    expect(codeOf(() => planOutput(repo, ctx))).toBe("output_in_repo");
    const other = join(w.base, "other-repo");
    realFs.mkdirSync(join(other, ".git"), { recursive: true });
    expect(codeOf(() => planOutput(join(other, "sub", "out"), ctx))).toBe("output_in_git_worktree");
    const wtree = join(w.base, "linked-wt");
    realFs.mkdirSync(wtree);
    realFs.writeFileSync(join(wtree, ".git"), "gitdir: /nowhere\n");
    expect(codeOf(() => planOutput(join(wtree, "out"), ctx))).toBe("output_in_git_worktree");
    const ok = join(w.base, "fresh", "nested", "out");
    expect(planOutput(ok, ctx)).toBe(ok);
    expect(realFs.existsSync(join(w.base, "fresh"))).toBe(false);
    expect(codeOf(() => planOutput("", ctx))).toBe("usage");
    expect(codeOf(() => planOutput(`${ok}${String.fromCharCode(0)}`, ctx))).toBe("usage");
  });

  it("et git-arbeidstre HØYERE opp enn den dypeste eksisterende mappen er også forbudt (katalog eller fil kalt .git), og en ren kjede godtas", () => {
    const w = ws("plan-output-ancestor");
    const repo = join(w.base, "fake-repo");
    realFs.mkdirSync(repo);
    const ctx = { sourceReal: realFs.realpathSync(w.src), repoRoot: repo };
    const dirRepo = join(w.base, "other-dir-repo");
    realFs.mkdirSync(join(dirRepo, ".git"), { recursive: true });
    realFs.mkdirSync(join(dirRepo, "a", "b"), { recursive: true });
    expect(codeOf(() => planOutput(join(dirRepo, "a", "b", "out"), ctx))).toBe("output_in_git_worktree");
    expect(codeOf(() => planOutput(join(dirRepo, "a", "b", "c", "d", "out"), ctx))).toBe("output_in_git_worktree");
    const fileRepo = join(w.base, "other-file-repo");
    realFs.mkdirSync(join(fileRepo, "a"), { recursive: true });
    realFs.writeFileSync(join(fileRepo, ".git"), "gitdir: /nowhere\n");
    expect(codeOf(() => planOutput(join(fileRepo, "a", "out"), ctx))).toBe("output_in_git_worktree");
    const clean = join(w.base, "clean", "a", "b");
    realFs.mkdirSync(clean, { recursive: true });
    expect(planOutput(join(clean, "out"), ctx)).toBe(join(clean, "out"));
    expect(planOutput(join(clean, "c", "d", "out"), ctx)).toBe(join(clean, "c", "d", "out"));
  });

  it("kilden kan også gjenkjennes kun ut fra sha256 av stien (slik gaten og rapporten kjenner den)", () => {
    const w = ws("plan-output-id");
    writeTree(w.src, { "a.txt": "a\n" });
    const sourceId = sha256Hex(realFs.realpathSync(w.src));
    const repoRoot = join(w.base, "fake-repo");
    realFs.mkdirSync(repoRoot);
    expect(codeOf(() => planOutput(join(w.src, "out"), { sourceId, repoRoot }))).toBe("output_inside_source");
    expect(codeOf(() => planOutput(join(w.src, "deep", "er", "out"), { sourceId, repoRoot }))).toBe("output_inside_source");
    expect(() => planOutput(join(w.base, "elsewhere"), { sourceId, repoRoot })).not.toThrow();
    expect(codeOf(() => planOutput(join(w.base, "elsewhere"), { sourceId, repoRoot: join(w.base, "no-such-repo") }))).toBe("repo_unresolvable");
  });

  it("replanOutput (fiksrunde 1, F8): samme mål passerer, og et mål som er flyttet av en symlenke eller har havnet i kilden eller repoet nektes", () => {
    const w = ws("replan");
    writeTree(w.src, { "a.txt": "a\n" });
    const repo = join(w.base, "fake-repo");
    realFs.mkdirSync(repo);
    const ctx = { sourceReal: realFs.realpathSync(w.src), repoRoot: repo };
    const ut = join(w.base, "ut");
    const planned = planOutput(ut, ctx);
    expect(() => replanOutput(ut, ctx, planned)).not.toThrow();
    realFs.mkdirSync(ut);
    expect(() => replanOutput(ut, ctx, planned)).not.toThrow();
    const moved = join(w.base, "flyttet");
    const plannedMoved = planOutput(moved, ctx);
    const other = join(w.base, "annen");
    realFs.mkdirSync(other);
    link(other, moved);
    expect(codeOf(() => replanOutput(moved, ctx, plannedMoved))).toBe("output_changed");
    const intoSource = join(w.base, "til-kilden");
    const plannedIntoSource = planOutput(intoSource, ctx);
    link(w.src, intoSource);
    expect(codeOf(() => replanOutput(intoSource, ctx, plannedIntoSource))).toBe("output_inside_source");
    const intoRepo = join(w.base, "til-repoet");
    const plannedIntoRepo = planOutput(intoRepo, ctx);
    link(repo, intoRepo);
    expect(codeOf(() => replanOutput(intoRepo, ctx, plannedIntoRepo))).toBe("output_in_repo");
    const byId = { sourceId: sha256Hex(realFs.realpathSync(w.src)), repoRoot: repo };
    const idOut = join(w.base, "via-id");
    const plannedById = planOutput(idOut, byId);
    link(w.src, idOut);
    expect(codeOf(() => replanOutput(idOut, byId, plannedById))).toBe("output_inside_source");
    expect(codeOf(() => replanOutput(ut, ctx, `${planned}-annet`))).toBe("output_changed");
  });

  it("ensureOutputDir og writeNewFile: moduser 0700/0600, aldri overskriving, aldri gjennom en symlenke", () => {
    const w = ws("write");
    const dir = join(w.base, "o", "ut");
    ensureOutputDir(dir);
    expect(realFs.statSync(dir).mode & 0o077).toBe(0);
    writeNewFile(dir, "inventory.json", "one\n");
    expect(realFs.statSync(join(dir, "inventory.json")).mode & 0o077).toBe(0);
    expect(codeOf(() => writeNewFile(dir, "inventory.json", "two\n"))).toBe("output_exists");
    expect(realFs.readFileSync(join(dir, "inventory.json"), "utf8")).toBe("one\n");
    const victim = join(w.base, "victim.txt");
    realFs.writeFileSync(victim, "keep\n");
    link(victim, join(dir, "gate.json"));
    expect(codeOf(() => writeNewFile(dir, "gate.json", "x\n"))).toBe("output_exists");
    expect(realFs.readFileSync(victim, "utf8")).toBe("keep\n");
    link(join(w.base, "never-created.txt"), join(dir, "report.md"));
    expect(codeOf(() => writeNewFile(dir, "report.md", "x\n"))).toBe("output_exists");
    expect(realFs.existsSync(join(w.base, "never-created.txt"))).toBe(false);
    realFs.writeFileSync(join(w.base, "afile"), "x");
    expect(codeOf(() => ensureOutputDir(join(w.base, "afile")))).toBe("output_unusable");
    expect(codeOf(() => writeNewFile(join(w.base, "no-such-dir"), "x.json", "x"))).toBe("output_write_failed");
  });
});

describe("crm-inventory main(): kommandolinjen feiler lukket", () => {
  const run = async (argv, deps = {}) => {
    const cap = captureIo();
    const code = await main(argv, cap.io, deps);
    return { code, out: cap.out(), err: cap.err() };
  };
  const tokenArg = plantedSecrets(31).token;

  it("hjelp gir 0; manglende eller ugyldige valg gir 2 uten å ekkoe argumenter", async () => {
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("--source");
    for (const argv of [[], ["--source", "x"], ["--out", "y"], ["--source"], ["--source", "--out", "y"], ["--bogus", "1"], [tokenArg], [`--${tokenArg}`, "v"], ["--source", "a", "--source", "b", "--out", "c"], ["--source", "a", "--out", "c", "--max-depth", "abc"], ["--source", "a", "--out", "c", "--max-files", "0"], ["--source", "a", "--out", "c", "--max-depth", "100000"]]) {
      const r = await run(argv);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).not.toContain(tokenArg);
      expect(r.err.length).toBeGreaterThan(0);
    }
  });

  it("skriver inventory.json (modus 0600), gir 0, og viser aldri kildestien", async () => {
    const w = ws("main-ok");
    writeTree(w.src, miniCrm());
    const r = await run(["--source", w.src, "--out", w.out()]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("inventory.json");
    expect(r.out).not.toContain(w.base);
    expect(r.err).toBe("");
    const text = realFs.readFileSync(join(w.out(), "inventory.json"), "utf8");
    expect(() => validateInventory(JSON.parse(text))).not.toThrow();
    expect(realFs.statSync(join(w.out(), "inventory.json")).mode & 0o077).toBe(0);
    expect(realFs.readdirSync(w.out())).toEqual(["inventory.json"]);
    const again = await run(["--source", w.src, "--out", w.out()]);
    expect(again.code).toBe(2);
    expect(realFs.readFileSync(join(w.out(), "inventory.json"), "utf8")).toBe(text);
  });

  it("avkortet inventar gir exit 3, og filen er skrevet med truncated=true", async () => {
    const w = ws("main-trunc");
    writeTree(w.src, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.txt`, "x\n"])));
    const r = await run(["--source", w.src, "--out", w.out(), "--max-files", "3"]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("JA");
    expect(JSON.parse(realFs.readFileSync(join(w.out(), "inventory.json"), "utf8")).truncated).toBe(true);
  });

  it("uten skanner: exit 2 og ingenting skrevet (ikke engang utdatamappen)", async () => {
    const w = ws("main-noscanner");
    writeTree(w.src, { "a.txt": "a\n" });
    const r = await run(["--source", w.src, "--out", w.out()], { scanner: null });
    expect(r.code).toBe(2);
    expect(r.err).toContain("skanner");
    expect(realFs.existsSync(w.out())).toBe(false);
  });

  it("uventede feil gir exit 2 med kun navnet på feiltypen", async () => {
    const w = ws("main-boom");
    writeTree(w.src, { "a.txt": "a\n" });
    const real = await getScanner();
    const boom = { scanForSecrets: () => { throw new TypeError("details /private/path"); }, scanSecretSpans: real.scanSecretSpans };
    const r = await run(["--source", w.src, "--out", w.out()], { scanner: boom });
    expect(r.code).toBe(2);
    expect(r.err).toContain("TypeError");
    expect(r.err).not.toContain("private");
    expect(realFs.existsSync(w.out())).toBe(false);
  });

  it("siste port: finner skanneren noe i hele utdatateksten, skrives ingenting", async () => {
    const w = ws("main-lastgate");
    writeTree(w.src, { "a.txt": "a\n" });
    const real = await getScanner();
    const strict = {
      scanForSecrets: (t) => (t.includes('"files"') ? { text: "[REDACTED]", findings: [{ kind: "named_secret", count: 1 }] } : real.scanForSecrets(t)),
      scanSecretSpans: real.scanSecretSpans
    };
    const r = await run(["--source", w.src, "--out", w.out()], { scanner: strict });
    expect(r.code).toBe(2);
    expect(r.err).toContain("ingenting er skrevet");
    expect(realFs.existsSync(w.out())).toBe(false);
  });

  it("nekter utdata inne i kilden og inne i repoet, og rører ingenting", async () => {
    const w = ws("main-outguard");
    writeTree(w.src, miniCrm());
    const before = snapshot(w.src);
    const inSource = await run(["--source", w.src, "--out", join(w.src, "out")]);
    expect(inSource.code).toBe(2);
    expect(inSource.err).toContain("kildemappen");
    expect(snapshot(w.src)).toBe(before);
    const inRepo = join(REPO_ROOT, "tmp-jx4a-guard-must-not-exist");
    const r = await run(["--source", w.src, "--out", inRepo]);
    expect(r.code).toBe(2);
    expect(realFs.existsSync(inRepo)).toBe(false);
  });

  it("nekter en kilde inne i repoet", async () => {
    const r = await run(["--source", join(REPO_ROOT, "docs"), "--out", join(ws("repo-source").base, "o")]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("repoet");
  });

  it("et inventar som verktøyets egen validator avviser skrives aldri (fiksrunde 1, F7): en visningssti over 4096 tegn etter escaping gir exit 2 og ingenting skrevet", async () => {
    const seg = String.fromCodePoint(1).repeat(250); // hvert tegn blir \u{1} (5 tegn) i visningen: 1250 tegn per ledd
    const w = ws("main-f7");
    writeTree(w.src, { [[seg, seg, seg, seg, "f.txt"].join("/")]: "x\n", "ok.txt": "ok\n" });
    const r = await run(["--source", w.src, "--out", w.out()]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^inventaret avvises av verktøyets egen validator \([^)]+\): ingenting er skrevet\n$/);
    expect(r.err.length).toBeLessThan(200);
    expect(realFs.existsSync(w.out())).toBe(false);
    // tre ledd (under 4096 tegn) er et gyldig inventar, og uten den lange stien er det som før
    const ok = ws("main-f7-ok");
    writeTree(ok.src, { [[seg, seg, seg, "f.txt"].join("/")]: "x\n" });
    const good = await run(["--source", ok.src, "--out", ok.out()]);
    expect(good.code, good.err).toBe(0);
    const written = JSON.parse(realFs.readFileSync(join(ok.out(), "inventory.json"), "utf8"));
    expect(written.files.some((f) => f.path.length > 3000 && f.path.length <= 4096)).toBe(true);
    expect(validateInventory(written)).toBe(written);
  });

  it("utdatamappen byttet mot en symlenke til kilden etter planleggingen (reviewerens TOCTOU): nektes før noe skrives, og kilden er uendret (fiksrunde 1, F8)", async () => {
    const w = ws("main-f8-source");
    writeTree(w.src, miniCrm());
    realFs.mkdirSync(w.out(), { mode: 0o700 });
    const before = snapshot(w.src);
    let swaps = 0;
    const swap = () => {
      swaps += 1;
      if (swaps === 1) {
        realFs.renameSync(w.out(), `${w.out()}-flyttet`);
        realFs.symlinkSync(w.src, w.out());
      }
    };
    const r = await run(["--source", w.src, "--out", w.out()], { fs: { readdirSync: (p, o) => { swap(); return realFs.readdirSync(p, o); } } });
    expect(swaps).toBeGreaterThan(0);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("kildemappen");
    expect(snapshot(w.src)).toBe(before);
    expect(realFs.existsSync(join(w.src, "inventory.json"))).toBe(false);
    expect(realFs.readdirSync(`${w.out()}-flyttet`)).toEqual([]);
  });

  it("utdatamappen byttet mot en symlenke til en annen mappe etter planleggingen: nektes også (målet er ikke lenger det som ble sjekket)", async () => {
    const w = ws("main-f8-other");
    writeTree(w.src, miniCrm());
    realFs.mkdirSync(w.out(), { mode: 0o700 });
    const other = join(w.base, "annen");
    realFs.mkdirSync(other);
    let swaps = 0;
    const swap = () => {
      swaps += 1;
      if (swaps === 1) {
        realFs.renameSync(w.out(), `${w.out()}-flyttet`);
        realFs.symlinkSync(other, w.out());
      }
    };
    const r = await run(["--source", w.src, "--out", w.out()], { fs: { readdirSync: (p, o) => { swap(); return realFs.readdirSync(p, o); } } });
    expect(r.code).toBe(2);
    expect(r.err).toBe("utdatamappen er endret siden den ble sjekket: ingenting er skrevet\n");
    expect(realFs.readdirSync(other)).toEqual([]);
    expect(realFs.readdirSync(`${w.out()}-flyttet`)).toEqual([]);
  });

  it("uten noen bytte skrives inventaret som før (kontroll for F8: den nye sjekken nekter ikke en vanlig, ikke-eksisterende eller eksisterende utdatamappe)", async () => {
    const w = ws("main-f8-control");
    writeTree(w.src, miniCrm());
    realFs.mkdirSync(w.out("fins"), { mode: 0o700 });
    for (const out of [w.out("fins"), join(w.out("ny"), "dypt", "nede")]) {
      const r = await run(["--source", w.src, "--out", out]);
      expect(r.code, r.err).toBe(0);
      expect(realFs.existsSync(join(out, "inventory.json"))).toBe(true);
    }
  });
});
