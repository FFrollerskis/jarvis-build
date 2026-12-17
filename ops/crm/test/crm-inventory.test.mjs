import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as realFs from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, HARD_LIMITS, ToolError, canonicalJson, isSafeDisplayPath } from "../crm-common.mjs";
import { buildInventory, linesAt, resolveLimits, validateInventory } from "../crm-inventory.mjs";
import { getScanner, inventoryOf, link, makeWorkspace, miniCrm, plantedSecrets, pseudo, snapshot, writeTree } from "./helpers.mjs";

/**
 * WP-JX4a (JX4-02): inventaret over en syntetisk CRM-mappe. Alt her kjører mot ekte midlertidige mapper utenfor repoet (aldri mot repoet), med den DELTE hemmelighetsskanneren. Hemmelighetsverdier bygges ved kjøring.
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
const eacces = () => Object.assign(new Error("EACCES: permission denied, open '/private/customer/path'"), { code: "EACCES" });
const pathEndsWith = (p, tail) => Buffer.from(p).toString("utf8").endsWith(tail);
const byPath = (inv, path) => inv.files.find((f) => f.path === path);

describe("inventar over et syntetisk CRM", () => {
  it("kategorier, moduler, språk, rammeverk, lisenser, tabell- og API-kandidater, ruter og utgåtte deler", async () => {
    const w = ws("basic");
    writeTree(w.src, miniCrm());
    const inv = await inventoryOf(w.src);
    expect(inv.totals).toMatchObject({ files: 16, symlinks: 0, pruned_dirs: 0, special_files: 0, unreadable: 0, unscanned: 0, findings: 0 });
    expect(inv.truncated).toBe(false);
    expect(inv.truncation).toEqual([]);
    expect(inv.categories).toEqual({ source: 3, migration: 2, api_definition: 1, ui: 2, test: 1, config: 3, doc: 2, licence: 1, build_output: 0, dependency_cache: 0, binary: 1, data_dump: 0, secret_candidate: 0, unknown: 0 });
    expect(inv.modules.map((m) => [m.id, m.files])).toEqual([[".", 14], ["reports", 2]]);
    const [root, reports] = inv.modules;
    expect(root.frameworks).toEqual(["express", "react"]);
    expect(root.languages).toEqual({ javascript: 4, sql: 2 });
    expect(root.manifests).toEqual([{ name: "package.json", count: 1 }]);
    expect(root.lockfiles).toEqual([{ name: "package-lock.json", count: 1 }]);
    expect(root.licence_status).toBe("declared_known");
    expect(root.licence_fields).toEqual([{ manifest: "package.json", value: "MIT" }]);
    expect(root.licence_files).toEqual(["LICENSE"]);
    expect(root.table_candidates).toEqual([
      { name: "customers", path: "db/migrations/001_init.sql", line: 1 },
      { name: "public.orders", path: "db/migrations/001_init.sql", line: 3 },
      { name: "notes", path: "db/migrations/002_extra.sql", line: 1 }
    ]);
    expect(root.api_definition_files).toEqual(["api/openapi.yaml"]);
    expect(root.route_pattern_count).toBe(2);
    expect(root.possibly_retired).toEqual(["legacy"]);
    expect(reports.frameworks).toEqual(["flask", "sqlalchemy"]);
    expect(reports.languages).toEqual({ python: 1 });
    expect(reports.licence_status).toBe("declared_unknown");
    expect(reports.licence_fields).toEqual([{ manifest: "reports/pyproject.toml", value: "Proprietary-Custom" }]);
    expect(reports.route_pattern_count).toBe(1);
    expect(byPath(inv, "assets/logo.png")).toMatchObject({ category: "binary", content: "binary_allowed", module: "." });
    expect(byPath(inv, "reports/app.py").module).toBe("reports");
    expect(validateInventory(inv)).toBe(inv);
  });

  it("samme kilde to ganger gir byte-lik inventory.json (sortert, ingen tidsstempler, ingen absolutte stier)", async () => {
    const w = ws("determinism");
    writeTree(w.src, miniCrm());
    const a = canonicalJson(await inventoryOf(w.src));
    const b = canonicalJson(await inventoryOf(w.src));
    expect(a).toBe(b);
    expect(a).not.toContain(w.base);
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("rekkefølgen filsystemet leverer navn i har ingen betydning", async () => {
    const w = ws("order");
    writeTree(w.src, miniCrm());
    const normal = canonicalJson(await inventoryOf(w.src));
    const reversed = canonicalJson(await inventoryOf(w.src, {}, { readdirSync: (p, o) => realFs.readdirSync(p, o).reverse() }));
    expect(reversed).toBe(normal);
  });

  it("kilden er uendret etter en kjøring (navn, typer, størrelser og innholdshash)", async () => {
    const w = ws("readonly");
    writeTree(w.src, { ...miniCrm(), ".env": "A=b\n" });
    link("package.json", join(w.src, "alias.json"));
    const before = snapshot(w.src);
    await inventoryOf(w.src);
    expect(snapshot(w.src)).toBe(before);
  });

  it("alle stier i inventaret er trygge visningsstier uten absolutte deler", async () => {
    const w = ws("paths");
    writeTree(w.src, miniCrm());
    const inv = await inventoryOf(w.src);
    for (const f of inv.files) expect(isSafeDisplayPath(f.path)).toBe(true);
    expect(JSON.stringify(inv)).not.toContain(w.base);
  });
});

describe("symlenker følges aldri", () => {
  it("klassifiserer inni roten, utenfor roten og uløselige (dinglende og sløyfe), og følger ingen", async () => {
    const w = ws("symlinks");
    const outside = join(w.base, "outside");
    writeTree(outside, { "secret.txt": "not part of the source\n", "deep/x.txt": "x\n" });
    writeTree(w.src, { "real.txt": "hello\n", "sub/inner.txt": "inner\n" });
    link("real.txt", join(w.src, "link-file"));
    link("sub", join(w.src, "link-dir"));
    link(join(outside, "secret.txt"), join(w.src, "out-file"));
    link(outside, join(w.src, "out-dir"));
    link("nope/missing", join(w.src, "dangling"));
    link("loop-b", join(w.src, "loop-a"));
    link("loop-a", join(w.src, "loop-b"));
    link("..", join(w.src, "up"));
    link(".", join(w.src, "self"));
    const inv = await inventoryOf(w.src);
    const cls = Object.fromEntries(inv.symlinks.map((s) => [s.path, s.class]));
    expect(cls).toEqual({ "link-file": "inside_root", "link-dir": "inside_root", "out-file": "outside_root", "out-dir": "outside_root", dangling: "unresolved", "loop-a": "unresolved", "loop-b": "unresolved", up: "outside_root", self: "inside_root" });
    expect(inv.files.map((f) => f.path)).toEqual(["real.txt", "sub/inner.txt"]);
    expect(JSON.stringify(inv)).not.toContain("secret.txt");
    expect(JSON.stringify(inv)).not.toContain(outside);
    expect(inv.totals.symlinks).toBe(9);
  });

  it("selve kildemappen kan ikke være en symlenke ut av kontroll: roten løses opp før vandringen", async () => {
    const w = ws("rootlink");
    writeTree(w.src, { "a.txt": "a\n" });
    link(w.src, join(w.base, "alias-to-src"));
    const inv = await inventoryOf(join(w.base, "alias-to-src"));
    expect(inv.files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  it("en symlenke til en søsterkatalog hvis navn bare BEGYNNER som roten (src-crm2, src-crm-old) er utenfor roten: grensen er skråstreken", async () => {
    const w = ws("symlink-prefix");
    writeTree(w.src, { "real.txt": "r\n" });
    writeTree(`${w.src}2`, { "other.txt": "o\n" });
    writeTree(`${w.src}-old`, { "other.txt": "o\n" });
    link(join(`${w.src}2`, "other.txt"), join(w.src, "to-sibling-2"));
    link(`${w.src}-old`, join(w.src, "to-sibling-old"));
    link(join(w.src, "real.txt"), join(w.src, "to-own-file"));
    link(w.src, join(w.src, "to-root"));
    const inv = await inventoryOf(w.src);
    expect(Object.fromEntries(inv.symlinks.map((s) => [s.path, s.class]))).toEqual({ "to-sibling-2": "outside_root", "to-sibling-old": "outside_root", "to-own-file": "inside_root", "to-root": "inside_root" });
    expect(inv.files.map((f) => f.path)).toEqual(["real.txt"]);
  });
});

describe("spesialfiler og ulesbare oppføringer", () => {
  it("en FIFO åpnes aldri (ville blitt hengende) og registreres som spesialfil", () => {
    const w = ws("fifo");
    writeTree(w.src, { "ok.txt": "ok\n" });
    const mk = spawnSync("mkfifo", [join(w.src, "pipe")]);
    expect(mk.status).toBe(0);
    const t0 = Date.now();
    return inventoryOf(w.src).then((inv) => {
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(inv.special_files).toEqual([{ path: "pipe", kind: "fifo" }]);
      expect(inv.files.map((f) => f.path)).toEqual(["ok.txt"]);
      expect(inv.totals.special_files).toBe(1);
    });
  });

  it("en fil som ikke kan åpnes (EACCES) blir uleset, flagget og oppført som ulesbar, uten stien fra systemfeilen", async () => {
    const w = ws("unreadable");
    writeTree(w.src, { "ok.js": "x\n", "locked.txt": "hidden\n", "forbidden/inner.txt": "y\n" });
    const inv = await inventoryOf(w.src, {}, {
      openSync: (p, f) => {
        if (pathEndsWith(p, "/locked.txt")) throw eacces();
        return realFs.openSync(p, f);
      },
      readdirSync: (p, o) => {
        if (pathEndsWith(p, "/forbidden")) throw eacces();
        return realFs.readdirSync(p, o);
      }
    });
    expect(inv.unreadable).toEqual([
      { path: "forbidden", kind: "directory", error: "EACCES" },
      { path: "locked.txt", kind: "file", error: "EACCES" }
    ]);
    expect(byPath(inv, "locked.txt")).toMatchObject({ content: "unread", sha256: null, flags: ["read_error"] });
    expect(inv.totals).toMatchObject({ unreadable: 2, unscanned: 1 });
    expect(JSON.stringify(inv)).not.toContain("private");
    expect(validateInventory(inv)).toBe(inv);
  });

  it("en ulesbar rotkatalog gir et gyldig inventar med «.» som ulesbar katalog", async () => {
    const w = ws("rootdenied");
    writeTree(w.src, { "a.txt": "a\n" });
    const inv = await inventoryOf(w.src, {}, { readdirSync: () => { throw eacces(); } });
    expect(inv.unreadable).toEqual([{ path: ".", kind: "directory", error: "EACCES" }]);
    expect(inv.files).toEqual([]);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("kildefiler åpnes kun for lesing, med O_NOFOLLOW og O_NONBLOCK (aldri skrive-, opprett-, avkortings- eller tilleggsflagg)", async () => {
    const w = ws("open-flags");
    writeTree(w.src, { "a.txt": "a\n", "b/c.js": "c\n" });
    const seen = [];
    await inventoryOf(w.src, {}, { openSync: (p, f) => { seen.push(f); return realFs.openSync(p, f); } });
    const c = realFs.constants;
    expect(seen).toHaveLength(2);
    for (const flags of seen) {
      for (const [name, bit] of [["O_NOFOLLOW", c.O_NOFOLLOW], ["O_NONBLOCK", c.O_NONBLOCK]]) if (bit !== undefined) expect(flags & bit, name).toBe(bit);
      expect(flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_TRUNC | c.O_APPEND)).toBe(0);
    }
  });

  it("en fil som viser seg å ikke være en vanlig fil etter åpning (fstat) leses aldri og står som spesialfil", async () => {
    const w = ws("fstat-guard");
    writeTree(w.src, { "ok.txt": "ok\n", "odd.txt": "odd\n" });
    const names = new Map();
    const readNames = [];
    const inv = await inventoryOf(w.src, {}, {
      openSync: (p, f) => {
        const fd = realFs.openSync(p, f);
        names.set(fd, Buffer.from(p).toString("utf8"));
        return fd;
      },
      fstatSync: (fd) => {
        const st = realFs.fstatSync(fd);
        return names.get(fd).endsWith("/odd.txt") ? { isFile: () => false, size: st.size } : st;
      },
      readSync: (fd, ...rest) => {
        readNames.push(names.get(fd));
        return realFs.readSync(fd, ...rest);
      }
    });
    expect(inv.special_files).toEqual([{ path: "odd.txt", kind: "unknown" }]);
    expect(inv.files.map((f) => f.path)).toEqual(["ok.txt"]);
    expect(readNames.some((n) => n.endsWith("/odd.txt"))).toBe(false);
    expect(readNames.some((n) => n.endsWith("/ok.txt"))).toBe(true);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("lstat-feil og åpne-feil uten kode gir kun UNKNOWN", async () => {
    const w = ws("lstatfail");
    writeTree(w.src, { "a.txt": "a\n", "b.txt": "b\n" });
    const inv = await inventoryOf(w.src, {}, {
      lstatSync: (p) => {
        if (pathEndsWith(p, "/a.txt")) throw new Error("boom /private/x");
        return realFs.lstatSync(p);
      }
    });
    expect(inv.unreadable).toEqual([{ path: "a.txt", kind: "file", error: "UNKNOWN" }]);
    expect(JSON.stringify(inv)).not.toContain("boom");
  });
});

describe("tak: aldri stille avkorting", () => {
  it("antall oppføringer (file_count_cap)", async () => {
    const w = ws("cap-files");
    writeTree(w.src, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, "0")}.txt`, `${i}\n`])));
    const inv = await inventoryOf(w.src, { maxFiles: 10 });
    expect(inv.truncated).toBe(true);
    expect(inv.truncation).toEqual([{ reason: "file_count_cap", count: 20 }]);
    expect(inv.files).toHaveLength(10);
    expect(inv.files.map((f) => f.path)).toEqual(Array.from({ length: 10 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`));
  });

  it("antall oppføringer teller også kataloger og symlenker", async () => {
    const w = ws("cap-entries");
    writeTree(w.src, { "d1/a.txt": "a\n", "d2/b.txt": "b\n", "d3/c.txt": "c\n" });
    link("d1", join(w.src, "l1"));
    const inv = await inventoryOf(w.src, { maxFiles: 3 });
    expect(inv.truncated).toBe(true);
    expect(inv.truncation[0].reason).toBe("file_count_cap");
  });

  it("dybde (depth_cap): kataloger under taket er ikke vandret inn i, og det står i inventaret", async () => {
    const w = ws("cap-depth");
    writeTree(w.src, { "a/b/c/in.txt": "1\n", "a/b/c/d/e/out.txt": "2\n", "top.txt": "3\n" });
    const inv = await inventoryOf(w.src, { maxDepth: 3 });
    expect(inv.truncated).toBe(true);
    expect(inv.truncation).toEqual([{ reason: "depth_cap", count: 1 }]);
    expect(inv.files.map((f) => f.path)).toEqual(["a/b/c/in.txt", "top.txt"]);
    const full = await inventoryOf(w.src, { maxDepth: 5 });
    expect(full.truncated).toBe(false);
    expect(full.files).toHaveLength(3);
  });

  it("filstørrelse (file_size_cap): en for stor fil leses ikke, men står i inventaret som uleset", async () => {
    const w = ws("cap-size");
    writeTree(w.src, { "small.js": "x\n", "big.js": "y".repeat(100) });
    const inv = await inventoryOf(w.src, { maxFileBytes: 50 });
    expect(inv.truncation).toEqual([{ reason: "file_size_cap", count: 1 }]);
    expect(byPath(inv, "big.js")).toMatchObject({ size: 100, sha256: null, content: "unread", category: "source", flags: ["oversize_not_read"] });
    expect(byPath(inv, "small.js").content).toBe("text");
    expect(inv.totals.unscanned).toBe(1);
  });

  it("sum av lest data (total_bytes_cap): resten leses ikke", async () => {
    const w = ws("cap-total");
    writeTree(w.src, Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, "z".repeat(100)])));
    const inv = await inventoryOf(w.src, { maxTotalBytes: 250 });
    expect(inv.truncation).toEqual([{ reason: "total_bytes_cap", count: 3 }]);
    expect(inv.files.filter((f) => f.content === "unread").map((f) => f.flags)).toEqual([["total_cap_not_read"], ["total_cap_not_read"], ["total_cap_not_read"]]);
    expect(inv.totals.bytes_read).toBe(200);
  });

  it("funn (findings_cap) og kandidater (candidates_cap)", async () => {
    const w = ws("cap-findings");
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, `${plantedSecrets(i + 1).token}\n`]));
    writeTree(w.src, files);
    const inv = await inventoryOf(w.src, { maxFindings: 3 });
    expect(inv.secret_findings).toHaveLength(3);
    expect(inv.truncation).toEqual([{ reason: "findings_cap", count: 2 }]);
    const w2 = ws("cap-cands");
    writeTree(w2.src, { "db/migrations/001.sql": Array.from({ length: 5 }, (_, i) => `CREATE TABLE t${i} (id int);`).join("\n") });
    const inv2 = await inventoryOf(w2.src, { maxCandidates: 2 });
    expect(inv2.modules[0].table_candidates).toHaveLength(2);
    expect(inv2.truncation).toEqual([{ reason: "candidates_cap", count: 3 }]);
  });

  it("flere tak samtidig står alle i truncation, i fast rekkefølge", async () => {
    const w = ws("cap-multi");
    writeTree(w.src, { "a/b/c/d/deep.txt": "1\n", "big.txt": "y".repeat(100), "x1.txt": "1\n", "x2.txt": "2\n" });
    const inv = await inventoryOf(w.src, { maxDepth: 2, maxFileBytes: 50 });
    expect(inv.truncation.map((t) => t.reason)).toEqual(["depth_cap", "file_size_cap"]);
  });

  it("en svært stor (sparse) fil leses ikke og tar ingen tid", async () => {
    const w = ws("huge");
    writeTree(w.src, { "small.txt": "s\n" });
    realFs.writeFileSync(join(w.src, "huge.bin"), "");
    realFs.truncateSync(join(w.src, "huge.bin"), 300 * 1024 * 1024);
    const t0 = Date.now();
    const inv = await inventoryOf(w.src);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(byPath(inv, "huge.bin")).toMatchObject({ size: 300 * 1024 * 1024, content: "unread", sha256: null });
    expect(inv.truncation).toEqual([{ reason: "file_size_cap", count: 1 }]);
    expect(inv.totals.bytes_read).toBe(2);
  });

  it("resolveLimits: kun heltall mellom 1 og den harde grensen", () => {
    expect(resolveLimits({}).maxDepth).toBe(40);
    expect(resolveLimits({ maxDepth: 5 }).maxDepth).toBe(5);
    for (const bad of [{ maxDepth: 0 }, { maxFiles: 1.5 }, { maxFileBytes: -1 }, { maxDepth: 10 ** 9 }, { maxFiles: "10" }, { maxTotalBytes: Number.NaN }]) expect(() => resolveLimits(bad)).toThrow();
  });

  it("resolveLimits: den harde grensen selv og 1 er tillatt for hvert tak, null og én over grensen er det ikke", () => {
    expect(Object.keys(HARD_LIMITS).sort()).toEqual(Object.keys(DEFAULT_LIMITS).sort());
    for (const key of Object.keys(HARD_LIMITS)) {
      expect(DEFAULT_LIMITS[key], key).toBeLessThanOrEqual(HARD_LIMITS[key]);
      expect(resolveLimits({ [key]: HARD_LIMITS[key] })[key], key).toBe(HARD_LIMITS[key]);
      expect(resolveLimits({ [key]: 1 })[key], key).toBe(1);
      expect(() => resolveLimits({ [key]: HARD_LIMITS[key] + 1 }), key).toThrow(ToolError);
      expect(() => resolveLimits({ [key]: 0 }), key).toThrow(ToolError);
    }
  });

  it("grensene er inklusive: en fil på nøyaktig maxFileBytes leses, og lest sum kan nå nøyaktig maxTotalBytes", async () => {
    const w = ws("cap-boundaries");
    // 4096 byte: filene er store nok til å få hash (fiksrunde 1, F2: kun filer på minst 4096 byte har hash), så flagglisten er uendret
    writeTree(w.src, { "exact.txt": "e".repeat(4096), "over.txt": "o".repeat(4097) });
    const inv = await inventoryOf(w.src, { maxFileBytes: 4096 });
    expect(byPath(inv, "exact.txt")).toMatchObject({ content: "text", size: 4096, flags: [] });
    expect(byPath(inv, "over.txt")).toMatchObject({ content: "unread", size: 4097, flags: ["oversize_not_read"] });
    expect(inv.truncation).toEqual([{ reason: "file_size_cap", count: 1 }]);
    const w2 = ws("cap-total-exact");
    writeTree(w2.src, { "a.txt": "a".repeat(100), "b.txt": "b".repeat(100), "c.txt": "c" });
    const inv2 = await inventoryOf(w2.src, { maxTotalBytes: 200 });
    expect(inv2.totals.bytes_read).toBe(200);
    expect(byPath(inv2, "a.txt").content).toBe("text");
    expect(byPath(inv2, "b.txt").content).toBe("text");
    expect(byPath(inv2, "c.txt")).toMatchObject({ content: "unread", flags: ["total_cap_not_read"] });
    expect(inv2.truncation).toEqual([{ reason: "total_bytes_cap", count: 1 }]);
  });

  it("en nøkkel-lignende fil som ikke blir lest (for stor, tak nådd, lesefeil) har sha256 holdt tilbake også som flagg", async () => {
    const w = ws("cap-secret-unread");
    // ok.txt er over 4096 byte (hash, ingen flagg: fiksrunde 1, F2) og under taket; .env er over taket
    writeTree(w.src, { ".env": "k".repeat(6000), "ok.txt": "x\n".repeat(2100) });
    const tooBig = await inventoryOf(w.src, { maxFileBytes: 5000 });
    expect(byPath(tooBig, ".env")).toMatchObject({ category: "secret_candidate", content: "unread", sha256: null, flags: ["oversize_not_read", "sha256_withheld"] });
    const total = await inventoryOf(w.src, { maxTotalBytes: 50 });
    expect(byPath(total, ".env")).toMatchObject({ category: "secret_candidate", content: "unread", sha256: null, flags: ["sha256_withheld", "total_cap_not_read"] });
    const denied = await inventoryOf(w.src, {}, { openSync: (p, f) => { if (pathEndsWith(p, "/.env")) throw eacces(); return realFs.openSync(p, f); } });
    expect(byPath(denied, ".env")).toMatchObject({ category: "secret_candidate", content: "unread", sha256: null, flags: ["read_error", "sha256_withheld"] });
    for (const inv of [tooBig, total, denied]) expect(validateInventory(inv)).toBe(inv);
    expect(byPath(tooBig, "ok.txt").flags).toEqual([]);
  });

  it("taket for kandidater gjelder summen over alle filer, ikke per fil", async () => {
    const w = ws("cap-cands-total");
    const tables = (p) => [1, 2, 3].map((i) => `CREATE TABLE ${p}${i} (x int);`).join("\n") + "\n";
    writeTree(w.src, { "a.sql": tables("a"), "b.sql": tables("b") });
    const inv = await inventoryOf(w.src, { maxCandidates: 4 });
    expect(inv.modules[0].table_candidates.map((t) => t.name)).toEqual(["a1", "a2", "a3", "b1"]);
    expect(inv.truncation).toEqual([{ reason: "candidates_cap", count: 2 }]);
    const exact = await inventoryOf(w.src, { maxCandidates: 6 });
    expect(exact.modules[0].table_candidates).toHaveLength(6);
    expect(exact.truncated).toBe(false);
  });
});

describe("kataloger vi ikke vandrer inn i", () => {
  it("dyp node_modules, dist og .git registreres som én rad hver, og innholdet er ikke med", async () => {
    const w = ws("pruned");
    const deep = Array.from({ length: 25 }, (_, i) => `d${i}`).join("/");
    writeTree(w.src, { "src/index.js": "x\n", [`node_modules/${deep}/z.js`]: "z\n", "node_modules/pkg/package.json": "{}\n", "dist/bundle.js": "b\n", ".git/config": "[core]\n", ".git/objects/aa/bb": "obj\n", "web/vendor/lib.php": "<?php\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.files.map((f) => f.path)).toEqual(["src/index.js"]);
    expect(inv.pruned_dirs.map((d) => [d.path, d.kind])).toEqual([[".git", "vcs_metadata"], ["dist", "build_output"], ["node_modules", "dependency_cache"], ["web/vendor", "dependency_cache"]]);
    expect(inv.totals.pruned_dirs).toBe(4);
    expect(inv.truncated).toBe(false);
  });

  it("en .git-FIL (arbeidstre- eller submodul-peker) er også versjonskontroll og leses ikke", async () => {
    const w = ws("gitfile");
    writeTree(w.src, { ".git": "gitdir: ../elsewhere/.git/worktrees/x\n", "a.txt": "a\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.pruned_dirs).toEqual([{ path: ".git", kind: "vcs_metadata", module: "." }]);
    expect(inv.files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  it("navnet sammenlignes uten hensyn til store og små bokstaver", async () => {
    const w = ws("prunecase");
    writeTree(w.src, { "Node_Modules/x.js": "x\n", "DIST/y.js": "y\n", "ok.js": "z\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.pruned_dirs.map((d) => d.path)).toEqual(["DIST", "Node_Modules"]);
  });
});

describe("filnavn fra en fiendtlig kilde", () => {
  const BS = String.fromCharCode(92);
  it("linjeskift, tab, ESC, bidi, null-bredde, NBSP, linjeskille og ugyldig UTF-8 blir synlig escape; stiene er trygge og ulike", async () => {
    const w = ws("names");
    const ch = (cp) => String.fromCodePoint(cp);
    const names = [`new${"\n"}line.js`, `tab${"\t"}.js`, `esc${ch(0x1b)}[31m.js`, `rtl${ch(0x202e)}gnp.js`, `zw${ch(0x200b)}.js`, `nb${ch(0xa0)}sp.js`, `ls${ch(0x2028)}.js`, `bs${BS}x.js`, `lit${BS}u{a}.js`];
    for (const n of names) realFs.writeFileSync(join(w.src, n), "x\n");
    realFs.writeFileSync(Buffer.concat([Buffer.from(`${w.src}/bad-`), Buffer.from([0xff, 0xfe]), Buffer.from(".js")]), "bad\n");
    const inv = await inventoryOf(w.src);
    expect(inv.files).toHaveLength(names.length + 1);
    const paths = inv.files.map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const p of paths) {
      expect(isSafeDisplayPath(p)).toBe(true);
      expect(/[\p{C}\p{Zl}\p{Zp}]/u.test(p)).toBe(false);
    }
    expect(/\p{Cf}/u.test(canonicalJson(inv))).toBe(false);
    const bad = inv.files.find((f) => f.path.startsWith("bad-"));
    expect(bad.flags).toContain("name_invalid_utf8");
    expect(bad.path).toBe(`bad-${BS}x{ff}${BS}x{fe}.js`);
    expect(inv.files.filter((f) => f.flags.includes("name_escaped")).length).toBeGreaterThanOrEqual(8);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("modulnavnet (toppmappe) fra et fiendtlig navn er også trygt", async () => {
    const w = ws("namemod");
    realFs.mkdirSync(join(w.src, `evil${String.fromCodePoint(0x202e)}dir`));
    realFs.writeFileSync(join(w.src, `evil${String.fromCodePoint(0x202e)}dir`, "a.js"), "x\n");
    const inv = await inventoryOf(w.src);
    expect(inv.modules).toHaveLength(1);
    expect(inv.modules[0].id.includes(String.fromCodePoint(0x202e))).toBe(false);
    expect(validateInventory(inv)).toBe(inv);
  });
});

describe("innhold: tom, binær, ikke-UTF-8, UTF-16", () => {
  it("0 byte: flagget empty, ingen hash (filer under 4096 byte har den tilbakeholdt), kategori etter navn; 0 byte med .png er binary_mismatch", async () => {
    const w = ws("empty");
    writeTree(w.src, { "empty.js": "", "empty.png": "" });
    const inv = await inventoryOf(w.src);
    // Før fiksrunde 1 (F2) stod hashen av den tomme strengen her (e3b0c442…); størrelsesregelen tilbakeholder nå også hashen av en tom fil.
    expect(byPath(inv, "empty.js")).toMatchObject({ size: 0, content: "text", category: "source", flags: ["empty", "sha256_withheld"], sha256: null });
    expect(byPath(inv, "empty.png")).toMatchObject({ content: "binary_mismatch", category: "binary" });
  });

  it("binær forkledd som tekst og tekst forkledd som bilde", async () => {
    const w = ws("disguise");
    writeTree(w.src, { "evil.js": Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0]), "photo.png": "this is text, not a png\n", "ok.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "data.bin": Buffer.from([0, 1, 2, 3]), "x.pdf": "%PDF-1.4\n" });
    const inv = await inventoryOf(w.src);
    expect(byPath(inv, "evil.js")).toMatchObject({ content: "binary_disguised", category: "binary" });
    expect(byPath(inv, "photo.png")).toMatchObject({ content: "binary_mismatch", category: "binary" });
    expect(byPath(inv, "ok.png").content).toBe("binary_allowed");
    expect(byPath(inv, "data.bin").content).toBe("binary_unknown");
    expect(byPath(inv, "x.pdf").content).toBe("binary_allowed");
  });

  it("ikke-UTF-8-innhold skannes likevel (tapsbringende dekoding) og markeres", async () => {
    const w = ws("latin1");
    const token = plantedSecrets(4).token;
    writeTree(w.src, { "caf.txt": Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9]), Buffer.from(`\nkey ${token}\n`)]) });
    const inv = await inventoryOf(w.src);
    expect(byPath(inv, "caf.txt").flags).toEqual(["invalid_utf8", "sha256_withheld"]);
    expect(inv.secret_findings).toEqual([{ path: "caf.txt", line: 2, kind: "github_token" }]);
  });

  it("UTF-16 med BOM skannes som tekst, og funnet får riktig linjenummer", async () => {
    const w = ws("utf16");
    const token = plantedSecrets(5).token;
    writeTree(w.src, { "wide.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`first\n${token}\n`, "utf16le")]) });
    const inv = await inventoryOf(w.src);
    expect(byPath(inv, "wide.txt").flags).toContain("utf16_text");
    expect(inv.secret_findings).toEqual([{ path: "wide.txt", line: 2, kind: "github_token" }]);
  });
});

describe("hemmeligheter: kun sti, linje og type; aldri verdi", () => {
  it("et funn i innhold: type og linje, sha256 holdes tilbake, og verdien står ingen steder", async () => {
    const w = ws("secret-content");
    const s = plantedSecrets(7);
    // clean.txt er over 4096 byte: kun en stor, ufarlig fil har hash (fiksrunde 1, F2)
    writeTree(w.src, { "config/settings.txt": `line one\n${s.token}\n`, "keys/id_rsa": `${s.pem}\n`, "app.env.sample": `${s.named}\n`, "clean.txt": "nothing\n".repeat(600) });
    const inv = await inventoryOf(w.src);
    expect(inv.secret_findings).toEqual(
      expect.arrayContaining([
        { path: "config/settings.txt", line: 2, kind: "github_token" },
        { path: "keys/id_rsa", line: 1, kind: "private_key" },
        { path: "app.env.sample", line: 1, kind: "named_secret" }
      ])
    );
    for (const p of ["config/settings.txt", "keys/id_rsa", "app.env.sample"]) expect(byPath(inv, p)).toMatchObject({ sha256: null });
    expect(byPath(inv, "config/settings.txt").flags).toContain("sha256_withheld");
    expect(byPath(inv, "clean.txt").sha256).toMatch(/^[0-9a-f]{64}$/);
    const text = canonicalJson(inv);
    for (const v of [s.token, s.aws, s.named.split("=")[1], ...s.pem.split("\n").slice(1, 3)]) expect(text).not.toContain(v);
  });

  it("et funn per linje og type, selv når skanneren gir flere treff (PEM-blokk)", async () => {
    const w = ws("secret-dedupe");
    writeTree(w.src, { "k.txt": `${plantedSecrets(8).pem}\n` });
    const inv = await inventoryOf(w.src);
    expect(inv.secret_findings.filter((f) => f.path === "k.txt" && f.kind === "private_key")).toHaveLength(1);
  });

  it("filnavn som ligner en hemmelighet: stien redigeres, funnet har linje 0, og sha256 holdes tilbake", async () => {
    const w = ws("secret-name");
    const token = plantedSecrets(9).token;
    // filen er over hashterskelen (SHA256_MIN_BYTES): da er det navnefunnet alene som holder hashen tilbake (en liten fil ville blitt tilbakeholdt uansett)
    writeTree(w.src, { [`docs/${token}.md`]: "harmless\n".repeat(600) });
    const inv = await inventoryOf(w.src);
    expect(inv.files).toHaveLength(1);
    const f = inv.files[0];
    expect(f.size).toBeGreaterThanOrEqual(4096);
    expect(f.path).toBe("docs/[REDACTED:github_token].md");
    expect(f.flags).toEqual(expect.arrayContaining(["name_redacted", "sha256_withheld"]));
    expect(f.sha256).toBeNull();
    expect(inv.secret_findings).toEqual([{ path: "docs/[REDACTED:github_token].md", line: 0, kind: "github_token" }]);
    expect(canonicalJson(inv)).not.toContain(token);
  });

  it("katalognavn som ligner en hemmelighet: ett funn på katalogen, alle stier under er redigert", async () => {
    const w = ws("secret-dirname");
    const token = plantedSecrets(10).token;
    writeTree(w.src, { [`${token}/a.txt`]: "a\n", [`${token}/b.txt`]: "b\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.files.map((f) => f.path)).toEqual(["[REDACTED:github_token]/a.txt", "[REDACTED:github_token]/b.txt"]);
    expect(inv.secret_findings).toEqual([{ path: "[REDACTED:github_token]", line: 0, kind: "github_token" }]);
    expect(canonicalJson(inv)).not.toContain(token);
  });

  it("lisensfelt, tabellnavn og modulnavn med hemmelighetsform redigeres før de skrives", async () => {
    const w = ws("secret-fields");
    const tokenA = plantedSecrets(11).token;
    const tokenB = plantedSecrets(12).token;
    writeTree(w.src, { "package.json": JSON.stringify({ name: "x", license: tokenA }), "db/migrations/001.sql": `CREATE TABLE ${tokenB} (id int);\n` });
    const inv = await inventoryOf(w.src);
    expect(inv.modules[0].licence_fields).toEqual([{ manifest: "package.json", value: "[REDACTED:github_token]" }]);
    expect(inv.modules[0].licence_status).toBe("declared_unknown");
    expect(inv.modules[0].table_candidates[0].name).toBe("[REDACTED:github_token]");
    const text = canonicalJson(inv);
    expect(text).not.toContain(tokenA);
    expect(text).not.toContain(tokenB);
  });

  it("nøkkel-/credential-lignende filnavn flagges uten å lese verdien, og sha256 holdes tilbake", async () => {
    const w = ws("secret-candidates");
    // .env.example er over 4096 byte: kun en stor, ufarlig fil har hash (fiksrunde 1, F2)
    writeTree(w.src, { ".env": "A=1\n", "id_rsa": "not really a key\n", "config/credentials.json": "{}\n", "certs/server.pem": "x\n", ".env.example": "A=\n".repeat(1500) });
    const inv = await inventoryOf(w.src);
    expect(inv.categories.secret_candidate).toBe(4);
    for (const p of [".env", "id_rsa", "config/credentials.json", "certs/server.pem"]) expect(byPath(inv, p)).toMatchObject({ category: "secret_candidate", sha256: null, flags: ["sha256_withheld"] });
    expect(byPath(inv, ".env.example")).toMatchObject({ category: "config" });
    expect(byPath(inv, ".env.example").sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("et mønster som først oppstår når stiens ledd settes sammen (over en skråstrek) er redigert bort i HELE stien, og funnet er et navnefunn", async () => {
    const scanner = await getScanner();
    const up = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const host = `${"hooks"}.${"slack"}.${"com"}`;
    const chain = [host, "services", `T${pseudo(8, 61, up)}`, `B${pseudo(8, 62, up)}`, pseudo(24, 63)];
    const joined = chain.join("/");
    // forutsetning: ingen ledd alene er et funn, men den sammensatte stien er det (ellers sier testen ingenting)
    for (const seg of chain) expect(scanner.scanForSecrets(seg).findings, seg).toEqual([]);
    expect(scanner.scanForSecrets(`${joined}/a.txt`).findings.length).toBeGreaterThan(0);
    const w = ws("joined-secret");
    // over hashterskelen, så navnefunnet alene holder hashen tilbake (se testen over)
    writeTree(w.src, { [`${joined}/a.txt`]: "harmless\n".repeat(600) });
    const inv = await inventoryOf(w.src);
    const text = canonicalJson(inv);
    for (const seg of chain.slice(2)) expect(text).not.toContain(seg);
    expect(inv.files).toHaveLength(1);
    expect(inv.files[0].size).toBeGreaterThanOrEqual(4096);
    expect(inv.files[0].path).toBe("[REDACTED:webhook_url]/a.txt");
    expect(inv.files[0].flags).toEqual(expect.arrayContaining(["name_redacted", "sha256_withheld"]));
    expect(inv.files[0].sha256).toBeNull();
    expect(inv.secret_findings).toEqual([
      { path: "[REDACTED:webhook_url]", line: 0, kind: "webhook_url" },
      { path: "[REDACTED:webhook_url]/a.txt", line: 0, kind: "webhook_url" }
    ]);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("funnene får riktig linjenummer selv når skanneren leverer treffene i en annen rekkefølge enn de står i teksten", async () => {
    const real = await getScanner();
    const reversed = { scanForSecrets: real.scanForSecrets, scanSecretSpans: (t) => real.scanSecretSpans(t).slice().reverse() };
    const w = ws("spans-order");
    writeTree(w.src, { "multi.txt": `${plantedSecrets(71).token}\nfiller\n${plantedSecrets(72).aws}\nmore\n${plantedSecrets(73).token}\n` });
    const inv = buildInventory({ sourceReal: realFs.realpathSync(w.src) }, { scanner: reversed });
    expect(inv.secret_findings.map((f) => [f.line, f.kind])).toEqual([[1, "github_token"], [3, "aws_access_key"], [5, "github_token"]]);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("skanneren er påkrevd: uten den feiler bygging lukket", () => {
    const w = ws("noscanner");
    writeTree(w.src, { "a.txt": "a\n" });
    expect(() => buildInventory({ sourceReal: realFs.realpathSync(w.src) }, {})).toThrow(/skanner/);
    expect(() => buildInventory({ sourceReal: realFs.realpathSync(w.src) }, { scanner: { scanForSecrets: () => ({}) } })).toThrow(/skanner/);
  });
});

describe("moduler, manifester, rammeverk og lisenser", () => {
  it("nærmeste manifest avgjør modulen; uten manifest brukes toppmappen; filer i roten hører til «.»", async () => {
    const w = ws("modules");
    writeTree(w.src, { "x.txt": "x\n", "crm-a/a.js": "a\n", "crm-a/lib/b.js": "b\n", "crm-b/package.json": "{}\n", "crm-b/src/c.js": "c\n", "crm-b/tools/package.json": "{}\n", "crm-b/tools/t.js": "t\n" });
    const inv = await inventoryOf(w.src);
    const mod = Object.fromEntries(inv.files.map((f) => [f.path, f.module]));
    expect(mod).toEqual({ "x.txt": ".", "crm-a/a.js": "crm-a", "crm-a/lib/b.js": "crm-a", "crm-b/package.json": "crm-b", "crm-b/src/c.js": "crm-b", "crm-b/tools/package.json": "crm-b/tools", "crm-b/tools/t.js": "crm-b/tools" });
    expect(inv.modules.map((m) => m.id)).toEqual([".", "crm-a", "crm-b", "crm-b/tools"]);
  });

  it("symlenker og avgrensede kataloger får modul fra stien, og modulen finnes i listen", async () => {
    const w = ws("modules-links");
    writeTree(w.src, { "app/package.json": "{}\n", "app/node_modules/x.js": "x\n", "other/a.txt": "a\n" });
    link("a.txt", join(w.src, "other", "l"));
    const inv = await inventoryOf(w.src);
    expect(inv.pruned_dirs).toEqual([{ path: "app/node_modules", kind: "dependency_cache", module: "app" }]);
    expect(inv.symlinks).toEqual([{ path: "other/l", class: "inside_root", module: "other" }]);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("rammeverkstegn per manifesttype, uten falske treff på lignende navn", async () => {
    const w = ws("frameworks");
    writeTree(w.src, {
      "js/package.json": JSON.stringify({ name: "js", dependencies: { express: "4", "express-validator": "7" }, devDependencies: { react: "18", vue: "3" } }),
      "py/requirements.txt": "Django==4.2\ndjango-cors-headers==4\nflask-cors==4\nfastapi\n# sqlalchemy is not used\n",
      "rb/Gemfile": "source 'https://rubygems.org'\ngem 'rails', '~> 7.0'\ngem 'sinatra-contrib'\n",
      "java/pom.xml": "<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>\n",
      "net/App.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup/></Project>\n',
      "php/composer.json": JSON.stringify({ name: "a/b", require: { "laravel/framework": "^10" } }),
      "none/package.json": JSON.stringify({ name: "none", dependencies: { reactor: "1", "react-dom": "18" } })
    });
    const inv = await inventoryOf(w.src);
    const fw = Object.fromEntries(inv.modules.map((m) => [m.id, m.frameworks]));
    expect(fw.js).toEqual(["express", "react", "vue"]);
    expect(fw.py).toEqual(["django", "fastapi", "sqlalchemy"]);
    expect(fw.rb).toEqual(["rails"]);
    expect(fw.java).toEqual(["spring_boot"]);
    expect(fw.net).toEqual(["dotnet_aspnet"]);
    expect(fw.php).toEqual(["laravel"]);
    expect(fw.none).toEqual([]);
  });

  it("rammeverkstegn i tekstmanifester krever hele navn: et pakkenavn med tegn rett før eller etter gir ikke treff", async () => {
    const w = ws("frameworks-affixes");
    writeTree(w.src, {
      "neg/requirements.txt": ["my-flask==1", "my.django==2", "my_rails==3", "@scope/sinatra==4", "x/fastapi==5", "9flask", "flaskx==1", "flask.ext==2", "django_x", "rails-api"].join("\n") + "\n",
      "pos/requirements.txt": "Flask==2.0\n"
    });
    const inv = await inventoryOf(w.src);
    const fw = Object.fromEntries(inv.modules.map((m) => [m.id, m.frameworks]));
    expect(fw.neg).toEqual([]);
    expect(fw.pos).toEqual(["flask"]);
  });

  it("lisensstatus med flere deklarasjoner: ALLE må være kjente id-er for declared_known (og blanke rundt id-en teller ikke)", async () => {
    const w = ws("licences-many");
    writeTree(w.src, {
      "mixed/package.json": JSON.stringify({ name: "m", licenses: [{ type: "MIT" }, { type: "Custom-Terms" }] }),
      "both-known/package.json": JSON.stringify({ name: "b", licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] }),
      "array/package.json": JSON.stringify({ name: "a", license: ["MIT", "Custom-Terms"] }),
      "padded/package.json": JSON.stringify({ name: "p", license: " MIT " })
    });
    const inv = await inventoryOf(w.src);
    expect(Object.fromEntries(inv.modules.map((m) => [m.id, m.licence_status]))).toEqual({ array: "declared_unknown", "both-known": "declared_known", mixed: "declared_unknown", padded: "declared_known" });
    expect(inv.modules.find((m) => m.id === "mixed").licence_fields.map((f) => f.value)).toEqual(["Custom-Terms", "MIT"]);
  });

  it("lisensstatus: kjent id, ukjent id, bare fil og mangler; et uleselig JSON-manifest gir ingen data", async () => {
    const w = ws("licences");
    writeTree(w.src, {
      "known/package.json": JSON.stringify({ name: "k", license: "Apache-2.0" }),
      "unknown/package.json": JSON.stringify({ name: "u", license: "UNLICENSED" }),
      "expr/package.json": JSON.stringify({ name: "e", license: "(MIT OR Apache-2.0)" }),
      "fileonly/package.json": JSON.stringify({ name: "f" }),
      "fileonly/LICENSE": "text\n",
      "missing/package.json": JSON.stringify({ name: "m" }),
      "broken/package.json": "{ not json",
      "old/package.json": JSON.stringify({ name: "o", licenses: [{ type: "MIT", url: "x" }] }),
      "py/pyproject.toml": '[project]\nlicense = { text = "BSD-3-Clause" }\n',
      "mvn/pom.xml": "<project><licenses><license><name>Apache-2.0</name></license></licenses></project>\n"
    });
    const inv = await inventoryOf(w.src);
    const st = Object.fromEntries(inv.modules.map((m) => [m.id, m.licence_status]));
    expect(st).toEqual({ known: "declared_known", unknown: "declared_unknown", expr: "declared_unknown", fileonly: "file_only", missing: "missing", broken: "missing", old: "declared_known", py: "declared_known", mvn: "declared_known" });
  });

  it("tabellkandidater: varianter av CREATE TABLE telles, men kun i .sql-filer og kun navnet", async () => {
    const w = ws("tables");
    writeTree(w.src, {
      "db/migrations/001.sql": ['CREATE TABLE "Quoted" (id int);', "create table `tick` (id int);", "CREATE TEMP TABLE scratch (id int);", "CREATE TABLE IF NOT EXISTS app.items (id int);", "-- CREATE TABLE in_comment (x int);", "CREATE TABLE !!bad (x int);"].join("\n"),
      "notes.txt": "CREATE TABLE only_in_text (id int);\n"
    });
    const inv = await inventoryOf(w.src);
    const db = inv.modules.find((m) => m.id === "db");
    expect(db.table_candidates.map((t) => [t.name, t.line])).toEqual([["Quoted", 1], ["tick", 2], ["scratch", 3], ["app.items", 4], ["in_comment", 5]]);
  });

  it("rutemønstre telles i kildefiler, ikke i testfiler eller dokumentasjon", async () => {
    const w = ws("routes");
    writeTree(w.src, { "src/a.js": "app.get('/a', h);\nrouter.post('/b', h);\n", "src/a.test.js": "app.get('/a', h);\n", "docs/x.md": "app.get('/a', h);\n", "svc/Ctl.java": "@GetMapping(\"/x\")\n@PostMapping(\"/y\")\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.modules.reduce((n, m) => n + m.route_pattern_count, 0)).toBe(4);
  });

  it("mulig utgåtte deler: kun navnetegn, korteste sti", async () => {
    const w = ws("retired");
    writeTree(w.src, { "package.json": "{}\n", "old/a.js": "a\n", "old/inner/legacy.js": "b\n", "src/backup-2020/x.js": "c\n", "src/main.js": "d\n", "notes.bak": "e\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.modules[0].possibly_retired).toEqual(["notes.bak", "old", "src/backup-2020"]);
  });

  it("mulig utgåtte deler: en tilde SIST i et navn (editor-sikkerhetskopi) teller også, en tilde midt i navnet gjør det ikke", async () => {
    const w = ws("retired-tilde");
    writeTree(w.src, { "package.json": "{}\n", "src/main.js~": "a\n", "scratch~/n.txt": "b\n", "src/ok.js": "c\n", "tilde~mid/x.js": "d\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.modules[0].possibly_retired).toEqual(["scratch~", "src/main.js~"]);
  });
});

describe("linesAt: lineær tid og byte-lik utdata med den opprinnelige (kvadratiske) modellen (fiksrunde 1, F3)", () => {
  /** Den opprinnelige modellen fra før fiksrunden: ett indexOf-kall per treff, så en enkelt lang linje med mange treff ga kvadratisk tid. */
  const legacy = (text, offsets) => {
    const out = [];
    let line = 1;
    let pos = 0;
    for (const off of offsets) {
      let nl = text.indexOf("\n", pos);
      while (nl !== -1 && nl < off) {
        line += 1;
        pos = nl + 1;
        nl = text.indexOf("\n", pos);
      }
      out.push(line);
    }
    return out;
  };
  /** Definisjonen: 1 + antall linjeskift FØR forskyvet. */
  const oracle = (text, offsets) => offsets.map((off) => text.slice(0, off).split("\n").length);
  const SAMPLES = [
    ["tom tekst uten treff", "", []],
    ["tom tekst med ett treff i 0", "", [0]],
    ["én linje med flere treff på samme linje", "aaa bbb ccc ddd", [0, 4, 8, 12]],
    ["tomme linjer", "\n\n\nabc\n\n", [0, 1, 2, 3, 5, 6, 7]],
    ["CRLF", "a\r\nb\r\n\r\nc", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ["sluttlinje uten linjeskift", "x\ny\nz", [0, 2, 4]],
    ["linjeskift sist og treff etter det", "x\ny\n", [0, 2, 4]],
    ["forskyv nøyaktig på linjeskiftet og rett etter det", "ab\ncd\nef", [2, 3, 5, 6]],
    ["samme forskyv flere ganger", "a\nb\nc", [3, 3, 3]],
    ["flerbyte-tegn og surrogatpar (forskyv i UTF-16-enheter)", "é\n😀 x\n😀😀\nz", [0, 2, 3, 4, 5, 8, 9, 10, 12]],
    ["forskyv utenfor teksten", "a\nb", [5, 99]]
  ];

  it.each(SAMPLES)("%s: samme linjenumre som før og som definisjonen", (_name, text, offsets) => {
    expect(linesAt(text, offsets)).toEqual(legacy(text, offsets));
    expect(linesAt(text, offsets)).toEqual(oracle(text, offsets));
  });

  it("forskyv som ikke stiger gir det samme som før (modellen er ikke avhengig av at kalleren sorterer)", () => {
    const text = "a\nb\nc\nd\ne";
    for (const offsets of [[6, 0, 4, 2], [8, 8, 0, 8], [3, 2, 1, 0]]) expect(linesAt(text, offsets)).toEqual(legacy(text, offsets));
  });

  it("tilfeldige tekster og stigende forskyv: 400 tilfeller, alltid som før og som definisjonen", () => {
    let x = 20260117;
    const next = (n) => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return (x >>> 8) % n;
    };
    const alphabet = ["a", " ", "\n", "\r", "é", "😀", "\n"];
    for (let i = 0; i < 400; i += 1) {
      const text = Array.from({ length: next(200) }, () => alphabet[next(alphabet.length)]).join("");
      const offsets = Array.from({ length: next(30) }, () => next(text.length + 4)).sort((a, b) => a - b);
      expect(linesAt(text, offsets), JSON.stringify({ text, offsets })).toEqual(legacy(text, offsets));
      expect(linesAt(text, offsets), JSON.stringify({ text, offsets })).toEqual(oracle(text, offsets));
    }
  });

  it("kostnadsmodell (deterministisk, ingen klokke): hele teksten skannes høyst én gang uansett antall treff, og indexOf kalles høyst én gang per linjeskift pluss én", () => {
    const meter = (text) => {
      const stats = { calls: 0, scanned: 0 };
      return {
        stats,
        text: {
          indexOf: (needle, from = 0) => {
            const at = text.indexOf(needle, from);
            stats.calls += 1;
            stats.scanned += (at === -1 ? text.length : at) - from + 1;
            return at;
          }
        }
      };
    };
    // én lang linje med 50 000 treff
    const one = "k".repeat(200_000);
    const m1 = meter(one);
    const offsets1 = Array.from({ length: 50_000 }, (_, i) => i * 4);
    const out1 = linesAt(m1.text, offsets1);
    expect(out1.every((l) => l === 1)).toBe(true);
    expect(out1).toHaveLength(50_000);
    expect(m1.stats.calls).toBe(1);
    expect(m1.stats.scanned).toBeLessThanOrEqual(one.length + 1);
    // 300 linjer à 1 000 tegn, 40 treff per linje
    const many = Array.from({ length: 300 }, () => "k".repeat(999)).join("\n");
    const m2 = meter(many);
    const offsets2 = Array.from({ length: 12_000 }, (_, i) => Math.floor((i * many.length) / 12_000));
    const out2 = linesAt(m2.text, offsets2);
    expect(out2).toEqual(legacy(many, offsets2));
    expect(m2.stats.calls).toBeLessThanOrEqual(300 + 1);
    expect(m2.stats.scanned).toBeLessThanOrEqual(many.length + 2);
  });

  it("2 MiB på én linje med 100 000 treff tar under 2 sekunder (den kvadratiske modellen brukte flere sekunder), med riktig utdata", () => {
    const text = "k".repeat(2 * 1024 * 1024);
    const offsets = Array.from({ length: 100_000 }, (_, i) => i * 20);
    const t0 = performance.now();
    const out = linesAt(text, offsets);
    const ms = performance.now() - t0;
    expect(out).toHaveLength(100_000);
    expect(out.every((l) => l === 1)).toBe(true);
    expect(ms, `brukte ${Math.round(ms)} ms`).toBeLessThan(2000);
  });

  it("gjennom inventaret: funn og tabellkandidater får riktig linje med CRLF, tomme linjer, flere treff på én linje og en sluttlinje uten linjeskift", async () => {
    const w = ws("lines-integration");
    const a = plantedSecrets(51);
    const b = plantedSecrets(52);
    writeTree(w.src, {
      "notes/hits.txt": `first\r\n${a.token} ${b.token} ${a.aws}\r\n\r\n${b.token}`,
      "db/schema.sql": "CREATE TABLE a (x int);\r\n\r\nCREATE TABLE b (y int);\r\nCREATE TABLE c (z int);"
    });
    const inv = await inventoryOf(w.src);
    expect(inv.secret_findings.map((f) => `${f.path}:${f.line}:${f.kind}`).sort()).toEqual(["notes/hits.txt:2:aws_access_key", "notes/hits.txt:2:github_token", "notes/hits.txt:4:github_token"]);
    const db = inv.modules.find((m) => m.table_candidates.length > 0);
    expect(db.table_candidates.map((t) => [t.name, t.line])).toEqual([["a", 1], ["b", 3], ["c", 4]]);
    expect(validateInventory(inv)).toBe(inv);
  });

  it("gjennom inventaret: én lang linje med 4000 treff gir ett funn per type og linje, og det neste linjeskiftet teller riktig", async () => {
    const w = ws("lines-longline");
    const line = Array.from({ length: 4000 }, (_, i) => `${"AK"}${"IA"}${pseudo(16, 700 + i, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}`).join(" ");
    writeTree(w.src, { "dump/line.txt": `${line}\nlast\n${plantedSecrets(53).token}\n` });
    const inv = await inventoryOf(w.src);
    expect(inv.secret_findings).toEqual([
      { path: "dump/line.txt", line: 1, kind: "aws_access_key" },
      { path: "dump/line.txt", line: 3, kind: "github_token" }
    ]);
  });
});

describe("per-fil sha256: tilbakeholdt for små filer og datadumper (fiksrunde 1, F2)", () => {
  // En hash av en liten fil med lav entropi (et 8-sifret nummer, en e-postadresse) kan inverteres ved gjennomsøking: den er klartekst-ekvivalent og skal ikke stå i inventaret.
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const filler = (n) => "lorem ipsum dolor sit amet\n".repeat(Math.ceil(n / 27)).slice(0, n);

  it("en liten fil (et 8-sifret nummer, en e-postadresse) har ingen hash i inventory.json, og hashen av innholdet står ikke i utdata", async () => {
    const w = ws("sha-small");
    const files = { "tiny.txt": "12345678\n", "tiny-nonl.txt": "12345678", "mail.txt": "owner@example.invalid\n", "deep/er/note.md": "kort\n" };
    writeTree(w.src, files);
    const inv = await inventoryOf(w.src);
    expect(inv.files).toHaveLength(4);
    for (const f of inv.files) {
      expect(f.sha256, f.path).toBeNull();
      expect(f.flags, f.path).toContain("sha256_withheld");
    }
    const text = canonicalJson(inv);
    for (const content of Object.values(files)) expect(text).not.toContain(sha(content));
    expect(validateInventory(inv)).toBe(inv);
  });

  it("grensen er 4096 byte: 4095 byte har ingen hash, 4096 og 4097 har riktig sha256; tom fil har ingen", async () => {
    const w = ws("sha-boundary");
    const files = { "n4095.txt": filler(4095), "n4096.txt": filler(4096), "n4097.txt": filler(4097), "n1.txt": "x", "n0.txt": "" };
    writeTree(w.src, files);
    const inv = await inventoryOf(w.src);
    expect(byPath(inv, "n4095.txt")).toMatchObject({ size: 4095, sha256: null });
    expect(byPath(inv, "n4095.txt").flags).toEqual(["sha256_withheld"]);
    for (const p of ["n4096.txt", "n4097.txt"]) {
      expect(byPath(inv, p).sha256, p).toBe(sha(files[p]));
      expect(byPath(inv, p).flags, p).toEqual([]);
    }
    expect(byPath(inv, "n1.txt")).toMatchObject({ sha256: null, flags: ["sha256_withheld"] });
    expect(byPath(inv, "n0.txt")).toMatchObject({ size: 0, sha256: null, flags: ["empty", "sha256_withheld"] });
    expect(validateInventory(inv)).toBe(inv);
  });

  it("en stor, ufarlig fil har hash i hver kategori som ikke er datadump (kilde, konfig, dokument, UI, test, migrasjon, API, lisens, tillatt binær)", async () => {
    const w = ws("sha-large");
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 1)]);
    const files = { "src/big.js": filler(5000), "cfg/big.yaml": filler(5000), "docs/big.md": filler(5000), "ui/big.css": filler(5000), "tests/big.test.js": filler(5000), "db/migrations/001_big.sql": filler(5000), "api/big.proto": filler(5000), LICENSE: filler(5000), "assets/big.png": png };
    writeTree(w.src, files);
    const inv = await inventoryOf(w.src);
    expect(Object.keys(inv.categories).filter((c) => inv.categories[c] > 0).sort()).toEqual(["api_definition", "binary", "config", "doc", "licence", "migration", "source", "test", "ui"]);
    expect(inv.files).toHaveLength(Object.keys(files).length);
    for (const [p, content] of Object.entries(files)) {
      expect(byPath(inv, p).sha256, p).toBe(sha(content));
      expect(byPath(inv, p).flags, p).toEqual([]);
    }
    expect(validateInventory(inv)).toBe(inv);
  });

  it("en datadump har aldri hash, heller ikke når den er stor (CSV, TSV, ndjson, jsonl, LDIF, VCF, ICS, SQL-dump, sqlite)", async () => {
    const w = ws("sha-dump");
    const sqlite = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(6000, 3)]);
    const files = { "x/contacts.csv": filler(6000), "x/rows.tsv": filler(6000), "x/events.ndjson": filler(6000), "x/events.jsonl": filler(6000), "x/dir.ldif": filler(6000), "x/people.vcf": filler(6000), "x/cal.ics": filler(6000), "x/all.sql": filler(6000), "x/app.sqlite": sqlite };
    writeTree(w.src, files);
    const inv = await inventoryOf(w.src);
    expect(inv.categories.data_dump).toBe(Object.keys(files).length);
    for (const f of inv.files) {
      expect(f.size, f.path).toBeGreaterThanOrEqual(4096);
      expect(f.category, f.path).toBe("data_dump");
      expect(f.sha256, f.path).toBeNull();
      expect(f.flags, f.path).toContain("sha256_withheld");
    }
    const text = canonicalJson(inv);
    for (const content of [filler(6000), sqlite]) expect(text).not.toContain(sha(content));
    expect(validateInventory(inv)).toBe(inv);
  });

  it("filer med funn eller hemmelighetslignende navn har fortsatt ingen hash, også når de er store (som før)", async () => {
    const w = ws("sha-secrets-large");
    writeTree(w.src, { "docs/leak.txt": `${filler(5000)}\n${plantedSecrets(41).token}\n`, ".env": filler(5000), "docs/ok.md": filler(5000) });
    const inv = await inventoryOf(w.src);
    expect(byPath(inv, "docs/leak.txt")).toMatchObject({ sha256: null });
    expect(byPath(inv, ".env")).toMatchObject({ sha256: null, category: "secret_candidate" });
    expect(byPath(inv, "docs/ok.md").sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("CLI-grensesnittet i prosessen", () => {
  it("buildInventory avviser manglende kilde", async () => {
    const scanner = await getScanner();
    expect(() => buildInventory({}, { scanner })).toThrow();
    expect(() => buildInventory({ sourceReal: "" }, { scanner })).toThrow();
  });
  it("pseudo er deterministisk og frøavhengig (hjelper for testene)", () => {
    expect(pseudo(10, 1)).toBe(pseudo(10, 1));
    expect(pseudo(10, 1)).not.toBe(pseudo(10, 2));
  });
});
