import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CATALOG_FILE, CATALOG_KINDS, GENESIS_PREV, INVENTORY_FILE, appendCatalogEntry, canonicalJson, catalogHealth, catalogSummary, entryHash, headProblem, localFacts, manifestSha256, openCatalogRecorder, openInventory, parseCatalog, readCatalog,
  rebuildCatalog, restorePoints, setCreatedFields, verifyCatalog
} from "../lib/catalog.mjs";
import { manifestProblems } from "../lib/restore-verify.mjs";
import { listCompleteSets } from "../lib/schedule.mjs";
import { emptyStatus } from "../lib/state.mjs";
import { cleanupTempDirs, makeSet, tempDir } from "./helpers.mjs";

afterAll(cleanupTempDirs);
const T0 = new Date("2026-10-09T02:00:00.000Z");
const H = 3_600_000;
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** Et oppsett med ekte filer: backup-mappe, state-mappe og katalogfil. */
function world() {
  const out = tempDir("ops2b-out-");
  const state = tempDir("ops2b-state-");
  const file = join(state, CATALOG_FILE);
  const logs = [];
  const log = (level, event, fields) => logs.push({ level, event, ...fields });
  const set = (hoursBefore, opts) => makeSet(out, new Date(T0.getTime() - hoursBefore * H), opts);
  const sets = () => listCompleteSets(out, { nowMs: T0.getTime() });
  return { out, state, file, logs, log, set, sets };
}

const recorderFor = (w, extra = {}) => openCatalogRecorder({ file: w.file, log: w.log, now: () => new Date(T0), ...extra });
const linesOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);
const writeLines = (file, lines) => writeFileSync(file, `${lines.join("\n")}\n`);

/** Det off-site-målet viser i testene: settene katalogen har bekreftet der (en ekte listing). */
const onTarget = (r) => new Set(r.entries.filter((e) => e.kind === "offsite_confirmed").map((e) => e.set));

/** Tre sett (eldst først) + en hendelse av hver av de viktigste slagene: en ekte kjede å manipulere. */
function chain() {
  const w = world();
  const old = w.set(72);
  const mid = w.set(48);
  const fresh = w.set(24);
  const r = recorderFor(w);
  for (const s of w.sets()) r.ensureSet(s);
  r.offsiteConfirmed(mid.name, { adapter: "local", verification: "sha256" }, new Date(T0.getTime() - 47 * H).toISOString());
  r.verification(mid.name, { ok: true, source: "local", tables: 12, rows: 340 }, new Date(T0.getTime() - 46 * H).toISOString());
  return { w, r, old, mid, fresh };
}

describe("OPS2b katalog: kanonisk form og kjede", () => {
  it("canonicalJson sorterer nøkler rekursivt, uten mellomrom; ikke-endelige tall og ustøttede verdier avvises", () => {
    expect(canonicalJson({ b: 1, a: { d: null, c: [2, "x", true] } })).toBe('{"a":{"c":[2,"x",true],"d":null},"b":1}');
    expect(canonicalJson({ a: undefined, b: 0 })).toBe('{"b":0}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: () => 1 })).toThrow();
  });

  it("første linje starter fra en fast genesis-verdi; hash = sha256(prev + kanonisk JSON uten hash); seq øker med én", () => {
    const { r } = chain();
    expect(r.entries[0].prev).toBe(GENESIS_PREV);
    expect(r.entries.map((e) => e.seq)).toEqual(r.entries.map((_, i) => i + 1));
    for (const [i, e] of r.entries.entries()) {
      const { hash, ...body } = e;
      expect(hash).toBe(sha(`${e.prev}${canonicalJson(body)}`));
      expect(hash).toBe(entryHash(e));
      if (i > 0) expect(e.prev).toBe(r.entries[i - 1].hash);
    }
  });

  it("filen er 0600, hver linje avsluttes med linjeskift, og den bare tilføyes til (gamle linjer står byte-likt)", () => {
    const { w, r, old } = chain();
    expect(statSync(w.file).mode & 0o777).toBe(0o600);
    const before = readFileSync(w.file, "utf8");
    expect(before.endsWith("\n")).toBe(true);
    r.prunedLocal(old.name, "retention");
    expect(readFileSync(w.file, "utf8").startsWith(before)).toBe(true);
    // en for bredt satt modus strammes igjen ved neste skriving
    chmodSync(w.file, 0o644);
    r.prunedOffsite(old.name, "local");
    expect(statSync(w.file).mode & 0o777).toBe(0o600);
  });

  it("katalogstien som symlenke eller katalog er en feil (aldri skrevet gjennom en lenke)", () => {
    const w = world();
    w.set(1);
    const target = join(tempDir("ops2b-elsewhere-"), "other.jsonl");
    writeFileSync(target, "");
    symlinkSync(target, w.file);
    const r = recorderFor(w);
    for (const s of w.sets()) r.ensureSet(s);
    expect(r.broken).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("");
    expect(readCatalog(w.file).problems).toEqual([{ code: "catalog_unreadable", line: null }]); // heller ikke LEST gjennom lenken
  });

  it("KUN kjente slag finnes, og ukjente/feilformede detaljer skrives aldri (lukket form)", () => {
    expect(CATALOG_KINDS).toEqual(["set_created", "offsite_confirmed", "restore_verified", "restore_failed", "pruned_local", "pruned_offsite", "drill", "production_restore_planned", "production_restore_applied", "production_restore_failed"]);
    const w = world();
    const s = w.set(1);
    const base = { at: T0.toISOString(), set: s.name, manifestSha256: null };
    const bad = [
      { kind: "offsite_confirmed", detail: { adapter: "ftp", verification: "sha256" } },
      { kind: "offsite_confirmed", detail: { adapter: "local", verification: "sha256", path: "/x" } },
      { kind: "restore_failed", detail: { source: "local", code: "some_free_text" } },
      { kind: "pruned_local", detail: { reason: "because" } },
      { kind: "drill", detail: { note: "x" } },
      { kind: "not_a_kind", detail: {} }
    ];
    for (const b of bad) expect(() => appendCatalogEntry(w.file, { ...base, ...b }, null), JSON.stringify(b)).toThrow(/lukket form/);
    expect(existsSync(w.file)).toBe(false);
  });
});

describe("OPS2b katalog: manipulasjon og avkorting oppdages (lukkede årsakskoder)", () => {
  const codes = (w) => readCatalog(w.file).problems.map((p) => p.code);

  it("redigert linje (verdi endret, gammel hash) -> catalog_hash_mismatch; omregnet hash -> neste linjes prev avviker", () => {
    const { w } = chain();
    const lines = linesOf(w.file);
    const edited = JSON.parse(lines[1]);
    edited.at = new Date(Date.parse(edited.at) + 1000).toISOString();
    writeLines(w.file, [lines[0], canonicalJson(edited), ...lines.slice(2)]);
    expect(codes(w)).toEqual(["catalog_hash_mismatch"]);
    const rehashed = { ...edited, hash: entryHash(edited) };
    writeLines(w.file, [lines[0], canonicalJson(rehashed), ...lines.slice(2)]);
    expect(codes(w)).toEqual(["catalog_prev_mismatch"]);
  });

  it("slettet linje og omstokkede linjer -> catalog_seq_gap", () => {
    const { w } = chain();
    const lines = linesOf(w.file);
    writeLines(w.file, [lines[0], ...lines.slice(2)]);
    expect(codes(w)).toEqual(["catalog_seq_gap"]);
    writeLines(w.file, [lines[0], lines[2], lines[1], ...lines.slice(3)]);
    expect(codes(w)).toEqual(["catalog_seq_gap"]);
  });

  it("ikke-kanonisk form, ekstra felt og søppellinje -> catalog_line_invalid; halv siste linje -> catalog_tail_incomplete", () => {
    const { w } = chain();
    const lines = linesOf(w.file);
    writeLines(w.file, [JSON.stringify(JSON.parse(lines[0]), null, 1).replace(/\n\s*/g, " "), ...lines.slice(1)]);
    expect(codes(w)).toEqual(["catalog_line_invalid"]);
    writeLines(w.file, [canonicalJson({ ...JSON.parse(lines[0]), extra: 1 }), ...lines.slice(1)]);
    expect(codes(w)).toEqual(["catalog_line_invalid"]);
    writeLines(w.file, [...lines, "not json"]);
    expect(codes(w)).toEqual(["catalog_line_invalid"]);
    writeFileSync(w.file, `${lines.join("\n")}\n{"v":1`);
    expect(codes(w)).toEqual(["catalog_tail_incomplete"]);
  });

  it("avkortet hale: hele linjer borte oppdages KUN mot catalog_head (som statusfilen bærer); en lengre katalog enn hodet er i orden", () => {
    const { w, r } = chain();
    const head = { seq: r.entries.at(-1).seq, hash: r.entries.at(-1).hash };
    const lines = linesOf(w.file);
    writeLines(w.file, lines.slice(0, -1));
    const cut = readCatalog(w.file);
    expect(cut.problems).toEqual([]); // kjeden i seg selv er gyldig
    expect(headProblem(cut.entries, head)).toBe("catalog_truncated");
    writeLines(w.file, lines);
    expect(headProblem(readCatalog(w.file).entries, head)).toBeNull();
    expect(headProblem(readCatalog(w.file).entries, { seq: 1, hash: r.entries[0].hash })).toBeNull();
    expect(headProblem(readCatalog(w.file).entries, { seq: 2, hash: r.entries[0].hash })).toBe("catalog_head_mismatch");
  });

  it("recorderen skriver ALDRI etter en brutt kjede, avkortet hale eller slettet fil (hodet finnes): ingen ny kjede i stillhet", () => {
    const { w, r } = chain();
    const head = { seq: r.entries.at(-1).seq, hash: r.entries.at(-1).hash };
    const lines = linesOf(w.file);
    for (const [label, mutate, reason] of [
      ["avkortet", () => writeLines(w.file, lines.slice(0, -1)), "catalog_truncated"],
      ["redigert", () => writeLines(w.file, [lines[0].replace(/"at":"[^"]*"/, '"at":"2020-01-01T00:00:00.000Z"'), ...lines.slice(1)]), "catalog_hash_mismatch"],
      ["slettet", () => rmSync(w.file), "catalog_missing"]
    ]) {
      mutate();
      const rec = recorderFor(w, { head });
      expect(rec.broken, label).toBe(true);
      expect(rec.problems[0], label).toBe(reason);
      const before = existsSync(w.file) ? readFileSync(w.file, "utf8") : null;
      rec.ensureSet(w.sets()[0]);
      rec.prunedLocal(w.sets()[0].name, "retention");
      expect(existsSync(w.file) ? readFileSync(w.file, "utf8") : null, label).toBe(before);
    }
    expect(w.logs.filter((l) => l.event === "catalog_broken")).toHaveLength(3);
  });
});

describe("OPS2b katalog: restore-punkter og LKG", () => {
  it("set_created bærer manifest-SHA, filer med SHA-256/størrelse og schema_head (kun gyldig form)", () => {
    const w = world();
    const s = w.set(1);
    const manifest = JSON.parse(readFileSync(join(s.dir, "manifest.json"), "utf8"));
    manifest.schema_head = "319_tool_executions_trail.sql";
    writeFileSync(join(s.dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const fields = setCreatedFields(w.sets()[0]);
    expect(fields.manifestSha256).toBe(sha(readFileSync(join(s.dir, "manifest.json"))));
    expect(fields.at).toBe(manifest.created_at_utc);
    expect(fields.detail.schema_head).toBe("319_tool_executions_trail.sql");
    expect(fields.detail.files.map((f) => f.name)).toEqual(["jarvis.dump.age", "infisical.dump.age", "langfuse.dump.age", "globals.sql.age"]);
    expect(fields.detail.files.every((f) => f.size === statSync(join(s.dir, f.name)).size)).toBe(true);
    manifest.schema_head = "319 Tool; DROP.sql";
    writeFileSync(join(s.dir, "manifest.json"), JSON.stringify(manifest));
    expect(setCreatedFields(w.sets()[0]).detail).not.toHaveProperty("schema_head");
    // restore-verifiseringen nekter det samme feltet (manifestet er ubetrodd)
    expect(manifestProblems(manifest)).toEqual(["schema_head er ikke et migrasjonsfilnavn"]);
    expect(manifestProblems({ ...manifest, schema_head: "319_tool_executions_trail.sql" })).toEqual([]);
  });

  it("LKG = NYESTE sett med bestått verifisering og intakt integritet; lkg_offsite krever i tillegg off-site-bekreftelse og at kopien er sett", () => {
    const { w, r, mid, fresh } = chain();
    const points = () => restorePoints(r.entries, { local: localFacts(w.out, r.entries.map((e) => e.set), w.sets()), offsite: onTarget(r) });
    const named = () => Object.fromEntries(points().map((p) => [p.set, p]));
    expect(named()[mid.name]).toMatchObject({ last_known_good: true, lkg_offsite: true, local: "present", intact: true, available: true });
    expect(named()[fresh.name]).toMatchObject({ last_known_good: false, lkg_offsite: false });
    // det NYESTE settet verifiseres (lokalt, uten off-site): LKG flytter, lkg_offsite blir stående
    r.verification(fresh.name, { ok: true, source: "local" }, new Date(T0.getTime() - H).toISOString());
    expect(named()[fresh.name]).toMatchObject({ last_known_good: true, lkg_offsite: false });
    expect(named()[mid.name]).toMatchObject({ last_known_good: false, lkg_offsite: true });
  });

  it("siste verifiseringshendelse (etter tidspunkt, ikke filrekkefølge) vinner: en senere feil tar fra settet LKG", () => {
    const { w, r, mid } = chain();
    const failedAt = new Date(T0.getTime() - H).toISOString();
    r.verification(mid.name, { ok: false, source: "local", code: "verify_mismatch" }, failedAt);
    let points = restorePoints(r.entries, { local: localFacts(w.out, [mid.name], w.sets()) });
    expect(points.every((p) => !p.last_known_good && !p.lkg_offsite)).toBe(true);
    // en ELDRE suksess tilføyd senere (statussynk) overstyrer ikke den nyere feilen
    r.verification(mid.name, { ok: true, source: "external" }, new Date(T0.getTime() - 40 * H).toISOString());
    points = restorePoints(r.entries, { local: localFacts(w.out, [mid.name], w.sets()) });
    expect(points.find((p) => p.set === mid.name)).toMatchObject({ last_known_good: false, verification: "failed" });
  });

  it("verifisering av ANNET innhold under samme navn (annen manifest-SHA) teller ikke, og settet er ikke intakt", () => {
    const { w, r, fresh } = chain();
    r.verification(fresh.name, { ok: true, source: "offsite", manifestSha256: sha("noe annet") }, new Date(T0.getTime() - H).toISOString());
    const p = restorePoints(r.entries, { local: localFacts(w.out, [fresh.name], w.sets()) }).find((x) => x.set === fresh.name);
    expect(p).toMatchObject({ intact: false, last_known_good: false });
  });

  it("endret lokalt manifest eller fil tar fra settet integriteten (LKG faller til et eldre intakt sett)", () => {
    const { w, r, mid, fresh } = chain();
    r.verification(fresh.name, { ok: true, source: "local" }, new Date(T0.getTime() - H).toISOString());
    const lkg = () => restorePoints(r.entries, { local: localFacts(w.out, r.entries.map((e) => e.set), w.sets()) }).find((p) => p.last_known_good)?.set;
    expect(lkg()).toBe(fresh.name);
    writeFileSync(join(fresh.dir, "manifest.json"), `${readFileSync(join(fresh.dir, "manifest.json"), "utf8")} `);
    expect(lkg()).toBe(mid.name);
  });

  it("et sett som er fjernet lokalt, men bekreftet off-site, er fortsatt tilgjengelig; fjernet begge steder er det ikke", () => {
    const { w, r, mid } = chain();
    const facts = () => localFacts(w.out, r.entries.map((e) => e.set), w.sets());
    const at = (offsite) => restorePoints(r.entries, { local: facts(), offsite }).find((p) => p.set === mid.name);
    rmSync(mid.dir, { recursive: true });
    r.prunedLocal(mid.name, "retention");
    expect(at(onTarget(r))).toMatchObject({ local: "pruned", offsite_state: "seen", available: true, last_known_good: true, lkg_offsite: true });
    // Kopien er ikke sett (ingen listing) eller målet viser den ikke: ført er ikke nok.
    expect(at(null)).toMatchObject({ offsite_state: "unknown", available: false, offsite_held: false, last_known_good: false });
    expect(at(new Set(["jarvis-backup-20000101T000000Z"]))).toMatchObject({ offsite_state: "not_found", available: false, lkg_offsite: false });
    r.prunedOffsite(mid.name, "local");
    expect(at(new Set([mid.name]))).toMatchObject({ available: false, last_known_good: false, lkg_offsite: false });
  });

  it("en vellykket verifisering fra off-site er bevis for at settet finnes off-site (verifisererens PC uten lokale sett)", () => {
    const w = world();
    const r = recorderFor(w);
    const name = "jarvis-backup-20261008T020000Z";
    r.verification(name, { ok: true, source: "offsite", manifestSha256: sha("m") }, T0.toISOString());
    const [p] = restorePoints(r.entries, { local: localFacts(w.out, [name], []), offsite: new Set([name]) });
    expect(p).toMatchObject({ local: "missing", available: true, last_known_good: true, lkg_offsite: true });
  });

  it("sammendraget til eksporten: tilstand, antall tilgjengelige punkter, LKG med alder i timer og off-site-merke, hode-seq", () => {
    const { w, r, mid } = chain();
    const points = restorePoints(r.entries, { local: localFacts(w.out, r.entries.map((e) => e.set), w.sets()), offsite: onTarget(r) });
    expect(catalogSummary({ entries: r.entries, broken: false, points, now: new Date(T0) })).toEqual({ state: "ok", restore_points: 3, last_known_good: { set: mid.name, age_hours: 48, offsite: true }, head_seq: r.entries.length });
    expect(catalogSummary({ entries: [], broken: false, points: [], now: new Date(T0) })).toEqual({ state: "empty", restore_points: 0, last_known_good: null, head_seq: null });
    expect(catalogSummary({ entries: r.entries, broken: true, points, now: new Date(T0) })).toEqual({ state: "broken", restore_points: null, last_known_good: null, head_seq: null });
    expect(catalogSummary({ entries: r.entries, broken: true, points, now: new Date(T0), problem: "catalog_truncated" })).toMatchObject({ state: "broken", problem: "catalog_truncated" });
    expect(catalogSummary({ entries: r.entries, broken: false, points, now: new Date(T0), warning: "near_limit" })).toMatchObject({ state: "ok", warning: "near_limit" });
    const unseen = restorePoints(r.entries, { offsite: new Set() }); // verken lokalt eller i målet
    expect(catalogSummary({ entries: r.entries, broken: false, points: unseen, now: new Date(T0) })).toMatchObject({ restore_points: 0, last_known_good: null });
  });

  it("catalogHealth: hodet i statusen teller - avkortet, byttet eller borte katalog er brutt, aldri ok", () => {
    const { w, r } = chain();
    const head = { seq: r.entries.length, hash: r.entries.at(-1).hash };
    expect(catalogHealth(w.file, head)).toEqual({ state: "ok" });
    expect(catalogHealth(w.file, { ...head, seq: head.seq + 1 })).toEqual({ state: "broken", problem: "catalog_truncated" });
    expect(catalogHealth(w.file, { ...head, hash: "0".repeat(64) })).toEqual({ state: "broken", problem: "catalog_head_mismatch" });
    expect(catalogHealth(join(w.state, "borte.jsonl"), head)).toEqual({ state: "broken", problem: "catalog_missing" });
  });

  it("PC-kvittering frem i tid føres ikke, og en LOKAL feil i statusen føres aldri via sync (den kan gjelde et annet sett)", () => {
    const { w, r, mid } = chain();
    const failures = () => r.entries.filter((e) => e.kind === "restore_failed");
    const report = { ok: false, set: mid.name, error_code: "verify_integrity", finished_at: new Date(T0.getTime() + H).toISOString() };
    expect(r.peerVerdict(report, T0.getTime())).toBeNull();
    const status = emptyStatus();
    Object.assign(status.restore_verify, { state: "failed", reported_by: "local", source: "local", last_set: mid.name, last_error_code: "verify_integrity", last_attempt_at: new Date(T0).toISOString() });
    r.sync(status, w.sets());
    expect(failures()).toEqual([]);
    Object.assign(status.restore_verify, { reported_by: "external_verifier" });
    r.sync(status, w.sets());
    expect(failures().map((e) => [e.set, e.detail])).toEqual([[mid.name, { source: "external", code: "verify_integrity" }]]);
  });

  it("oversikten over off-site: et avbrutt tikk skriver ingenting, og et merke uten en listing først skriver ingenting", () => {
    const file = join(tempDir("ops2b-inv-"), INVENTORY_FILE);
    let gone = false;
    const inventory = openInventory({ file, target: "mål", now: () => new Date(T0), abandoned: () => gone });
    const [first, second] = ["jarvis-backup-20261008T020000Z", "jarvis-backup-20261009T020000Z"];
    inventory.mark(first, true);
    expect(existsSync(file)).toBe(false);
    inventory.listed([first]);
    const before = readFileSync(file, "utf8");
    gone = true;
    inventory.listed([second]);
    inventory.mark(second, true);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("OPS2b katalog: idempotens i krokene", () => {
  it("samme sett/off-site-bekreftelse/verifisering skrives bare én gang; en ny bekreftelse etter pruned_offsite skrives", () => {
    const { w, r, mid } = chain();
    const n = r.entries.length;
    for (const s of w.sets()) r.ensureSet(s);
    r.offsiteConfirmed(mid.name, { adapter: "local", verification: "sha256" }, T0.toISOString());
    r.verification(mid.name, { ok: true, source: "local" }, new Date(T0.getTime() - 46 * H).toISOString());
    expect(r.entries).toHaveLength(n);
    r.prunedOffsite(mid.name, "local");
    r.offsiteConfirmed(mid.name, { adapter: "local", verification: "sha256" }, T0.toISOString());
    expect(r.entries).toHaveLength(n + 2);
  });

  it("sync fra status: off-site- og verifiseringsfakta føres én gang, uten å føre gamle FEIL (de kan gjelde et annet sett)", () => {
    const w = world();
    const s = w.set(2);
    const status = emptyStatus();
    Object.assign(status.offsite, { state: "ok", adapter: "local", verification: "sha256", last_set: s.name, last_success_at: new Date(T0.getTime() - H).toISOString() });
    Object.assign(status.restore_verify, { state: "ok", last_set: s.name, last_success_set: s.name, last_success_at: new Date(T0.getTime() - H).toISOString(), reported_by: "external_verifier", source: "offsite", tables: 4, rows: 9 });
    const r = recorderFor(w);
    r.sync(status, w.sets());
    r.sync(status, w.sets());
    expect(r.entries.map((e) => e.kind)).toEqual(["set_created", "offsite_confirmed", "restore_verified"]);
    expect(r.entries[2].detail).toEqual({ source: "external", tables: 4, rows: 9 });
    status.restore_verify.state = "failed";
    status.restore_verify.last_error_code = "verify_config_invalid";
    const r2 = recorderFor(w);
    r2.sync(status, w.sets());
    expect(r2.entries.filter((e) => e.kind === "restore_failed")).toHaveLength(0);
  });
});

describe("OPS2b katalog: rebuild og verify", () => {
  const statusFor = (s) => {
    const status = emptyStatus();
    Object.assign(status.offsite, { state: "ok", adapter: "local", verification: "sha256", last_set: s.name, last_success_at: new Date(T0.getTime() - H).toISOString() });
    Object.assign(status.restore_verify, { state: "ok", last_set: s.name, last_success_set: s.name, last_success_at: new Date(T0.getTime() - H / 2).toISOString(), source: "local" });
    return status;
  };

  it("rebuild er deterministisk: to tomme kataloger fra samme sett + status gir byte-like filer", () => {
    const w = world();
    w.set(48);
    const newest = w.set(24);
    const args = { outDir: w.out, sets: w.sets(), status: statusFor(newest), now: () => new Date(T0), log: w.log };
    const a = rebuildCatalog({ ...args, file: w.file, head: null });
    const other = join(tempDir("ops2b-other-"), CATALOG_FILE);
    const b = rebuildCatalog({ ...args, file: other, head: null, now: () => new Date(T0.getTime() + 5 * H) });
    expect(a).toMatchObject({ ok: true, created: 4, previous_head: null });
    expect(readFileSync(other, "utf8")).toBe(readFileSync(w.file, "utf8"));
    expect(b.head).toEqual(a.head);
  });

  it("rebuild overskriver ALDRI: eksisterende linjer står, bare mangler tilføyes; avvik (endret manifest) = ok:false uten ny linje for det settet", () => {
    const w = world();
    const first = w.set(48);
    const r = recorderFor(w);
    for (const s of w.sets()) r.ensureSet(s);
    const before = readFileSync(w.file, "utf8");
    const second = w.set(24);
    writeFileSync(join(first.dir, "manifest.json"), `${readFileSync(join(first.dir, "manifest.json"), "utf8")} `);
    const res = rebuildCatalog({ file: w.file, head: null, outDir: w.out, sets: w.sets(), status: emptyStatus(), now: () => new Date(T0), log: w.log });
    expect(res).toMatchObject({ ok: false, reason: "manifest_mismatch", created: 1 });
    expect(res.problems).toEqual([{ code: "manifest_mismatch", set: first.name }]);
    const after = readFileSync(w.file, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(linesOf(w.file).map((l) => JSON.parse(l).set)).toEqual([first.name, second.name]);
  });

  it("rebuild rører ikke en brutt kjede eller avkortet hale (ingen ny linje, ok:false)", () => {
    const w = world();
    w.set(48);
    const r = recorderFor(w);
    for (const s of w.sets()) r.ensureSet(s);
    const head = { seq: 1, hash: r.entries[0].hash };
    w.set(24);
    const args = { file: w.file, outDir: w.out, sets: w.sets(), status: emptyStatus(), now: () => new Date(T0), log: w.log };
    writeFileSync(w.file, "");
    expect(rebuildCatalog({ ...args, head })).toMatchObject({ ok: false, reason: "catalog_truncated", created: 0 });
    writeFileSync(w.file, "garbage\n");
    expect(rebuildCatalog({ ...args, head })).toMatchObject({ ok: false, reason: "catalog_line_invalid", created: 0 });
    expect(readFileSync(w.file, "utf8")).toBe("garbage\n");
  });

  it("rebuild med HELT borte katalog og et registrert hode nekter til tapet er akseptert, og melder det gamle hodet", () => {
    const w = world();
    w.set(24);
    const head = { seq: 3, hash: sha("x") };
    const args = { file: w.file, outDir: w.out, sets: w.sets(), status: emptyStatus(), now: () => new Date(T0), log: w.log, head };
    expect(rebuildCatalog(args)).toMatchObject({ ok: false, reason: "catalog_missing", created: 0 });
    expect(existsSync(w.file)).toBe(false);
    expect(rebuildCatalog({ ...args, acceptLost: true })).toMatchObject({ ok: true, created: 1, previous_head: head });
  });

  it("rebuild: et ført sett som er borte føres som pruned_local/observed_missing - men ikke når backup-mappen er helt tom (avmontert disk)", () => {
    const w = world();
    const old = w.set(48);
    w.set(24);
    const r = recorderFor(w);
    for (const s of w.sets()) r.ensureSet(s);
    rmSync(old.dir, { recursive: true });
    const res = rebuildCatalog({ file: w.file, head: null, outDir: w.out, sets: w.sets(), status: emptyStatus(), now: () => new Date(T0), log: w.log });
    expect(res).toMatchObject({ ok: true, created: 1 });
    expect(JSON.parse(linesOf(w.file).at(-1))).toMatchObject({ kind: "pruned_local", set: old.name, detail: { reason: "observed_missing" } });
    const empty = world();
    const er = recorderFor(empty);
    const elsewhere = tempDir("ops2b-tmp-");
    makeSet(elsewhere, T0);
    er.ensureSet(listCompleteSets(elsewhere)[0]);
    expect(er.entries).toHaveLength(1);
    const gone = rebuildCatalog({ file: empty.file, head: null, outDir: empty.out, sets: [], status: emptyStatus(), now: () => new Date(T0), log: empty.log });
    expect(gone).toMatchObject({ ok: true, created: 0, warnings: ["backup_dir_empty"] });
  });

  it("verify: gyldig kjede og sett = ok; endret manifest, endret fil (samme størrelse) og borte sett gir lukkede årsaker", async () => {
    const w = world();
    const a = w.set(48);
    const b = w.set(24);
    const r = recorderFor(w);
    for (const s of w.sets()) r.ensureSet(s);
    const head = { seq: r.entries.at(-1).seq, hash: r.entries.at(-1).hash };
    const run = () => verifyCatalog({ file: w.file, head, outDir: w.out, sets: w.sets() });
    await expect(run()).resolves.toMatchObject({ ok: true, reason: null, entries: 2, head_seq: 2, problems: [], unrecorded_sets: 0 });
    const dump = join(b.dir, "jarvis.dump.age");
    const body = readFileSync(dump);
    body[body.length - 1] ^= 0xff;
    writeFileSync(dump, body);
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "set_file_mismatch", problems: [{ code: "set_file_mismatch", set: b.name }] });
    writeFileSync(join(a.dir, "manifest.json"), `${readFileSync(join(a.dir, "manifest.json"), "utf8")} `);
    const res = await run();
    expect(res.problems).toContainEqual({ code: "manifest_mismatch", set: a.name });
    renameSync(b.dir, join(w.out, "moved-away"));
    await expect(run()).resolves.toMatchObject({ ok: false });
    expect((await run()).problems).toContainEqual({ code: "set_missing", set: b.name });
  });

  it("verify: katalogen mangler, avkortet hale og brutt kjede = ok:false, og INGEN LKG påstås", async () => {
    const { w, r } = chain();
    const head = { seq: r.entries.at(-1).seq, hash: r.entries.at(-1).hash };
    const run = () => verifyCatalog({ file: w.file, head, outDir: w.out, sets: w.sets() });
    await expect(run()).resolves.toMatchObject({ ok: true });
    writeLines(w.file, linesOf(w.file).slice(0, -1));
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "catalog_truncated", last_known_good: null, lkg_offsite: null });
    rmSync(w.file);
    await expect(run()).resolves.toMatchObject({ ok: false, reason: "catalog_missing", head_seq: null });
  });

  it("parseCatalog: tom fil er en tom, gyldig katalog", () => {
    expect(parseCatalog("")).toEqual({ entries: [], problems: [] });
    mkdirSync(tempDir("ops2b-x-"), { recursive: true });
    appendFileSync(join(tempDir("ops2b-y-"), "c.jsonl"), "");
    expect(manifestSha256(tempDir("ops2b-z-"))).toBeNull();
  });
});

// Vekst: taket varsles i god tid, katalogen blir aldri uleselig av seg selv, og det finnes en utvei.
describe("OPS2b fiks: katalogen har et tak med varsel og utvei", () => {
  it("ved 75 % av taket varsles near_limit; uten plass til en linje til er den full (også for status), og forbi taket skrives ikke - katalogen står lesbar og gyldig", () => {
    const w = world();
    for (const h of [120, 96, 72, 48, 24]) w.set(h);
    recorderFor(w).ensureSet(w.sets()[0]);
    const one = statSync(w.file).size;
    const maxBytes = Math.round(one * 6.5);
    const r = openCatalogRecorder({ file: w.file, maxBytes, log: w.log, now: () => new Date(T0) });
    expect(r.warning).toBeNull();
    for (const s of w.sets().slice(1)) r.ensureSet(s);
    expect([r.warning, r.entries.length]).toEqual(["near_limit", 5]);
    expect(catalogHealth(w.file, null, { maxBytes })).toEqual({ state: "ok", warning: "near_limit" });
    w.set(12);
    expect(r.ensureSet(w.sets().at(-1))).not.toBeNull();
    expect(r.warning).toBe("full"); // ingen plass til en linje til, før et eneste skriveforsøk har feilet
    expect(catalogHealth(w.file, null, { maxBytes })).toEqual({ state: "ok", warning: "full" });
    w.set(6);
    expect(r.ensureSet(w.sets().at(-1))).toBeNull();
    expect([r.warning, r.broken, r.entries.length]).toEqual(["full", false, 6]);
    expect(w.logs.filter((l) => l.event === "catalog_full")).toHaveLength(1);
    expect(readCatalog(w.file)).toMatchObject({ problems: [], exists: true });
    expect(catalogHealth(w.file, null)).toEqual({ state: "ok" });
    const fresh = openCatalogRecorder({ file: join(w.state, "tom.jsonl"), maxBytes: Math.round(one * 1.5), log: w.log, now: () => new Date(T0) });
    fresh.ensureSet(w.sets()[0]); // den lengste linjen regnes også når den først skrives i denne kjøringen
    expect(fresh.warning).toBe("full");
  });

  it("nesten full katalog: rebuild --accept-lost-catalog arkiverer den (beholdes) og bygger en ny; en frisk katalog arkiveres ikke", () => {
    const w = world();
    w.set(48);
    w.set(24);
    const r = recorderFor(w);
    for (const s of w.sets()) r.ensureSet(s);
    for (let i = 1; i <= 4; i += 1) r.verification(w.sets()[0].name, { ok: true, source: "local" }, new Date(T0.getTime() - i * H).toISOString());
    const before = readFileSync(w.file, "utf8");
    const size = Buffer.byteLength(before);
    const head = { seq: r.entries.length, hash: r.entries.at(-1).hash };
    const rebuild = (maxBytes) => rebuildCatalog({ file: w.file, head, outDir: w.out, sets: w.sets(), status: emptyStatus(), acceptLost: true, maxBytes, now: () => new Date(T0) });
    expect(rebuild(size * 4)).toMatchObject({ ok: true, preserved: null, created: 0 });
    const rotated = rebuild(Math.round(size * 1.2));
    expect(rotated).toMatchObject({ ok: true, created: 2 });
    expect(readFileSync(join(w.state, rotated.preserved), "utf8")).toBe(before);
    expect(readCatalog(w.file)).toMatchObject({ problems: [] });
  });
});
