import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CATALOG_FILE, readCatalog, rebuildCatalog } from "../lib/catalog.mjs";
import { loadScheduleConfig } from "../lib/config.mjs";
import { OffsiteError, prepareSetForOffsite } from "../lib/offsite.mjs";
import { ScheduleError, buildDefaultDeps, listCompleteSets, runTick } from "../lib/schedule.mjs";
import { VERIFY_REPORT_FILE, buildVerifyReport, emptyStatus, readPeerVerifyReport, readStatusFile } from "../lib/state.mjs";
import { RECIPIENT, cleanupTempDirs, fakeEncryptManifest, hoursAgo, makeSet, stampOf, tempDir } from "./helpers.mjs";

afterAll(cleanupTempDirs);
const T0 = new Date("2026-10-09T02:00:00.000Z");
const H = 3_600_000;
const D = 24 * H;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const nameOf = (msAfterT0) => `jarvis-backup-${stampOf(new Date(T0.getTime() + msAfterT0))}`;

function fakeSink() {
  const state = { remote: new Set(), pushes: [], failWith: null, listFails: false, fetchFails: false };
  return {
    state, adapter: "local", label: "local:fake",
    list: async () => {
      if (state.listFails) throw new OffsiteError("offsite_failed", "målet svarer ikke");
      return [...state.remote].sort();
    },
    push: async (prepared) => {
      if (state.failWith) throw state.failWith;
      state.pushes.push(prepared.name);
      state.remote.add(prepared.name);
      return { verification: "sha256", files: prepared.files.length, bytes: prepared.bytes };
    },
    verify: async (prepared) => ({ verification: "sha256", files: prepared.files.length, bytes: prepared.bytes }),
    fetch: async (name, dest) => {
      if (state.fetchFails) throw new OffsiteError("offsite_failed", "nettverksfeil ved henting");
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, "jarvis.dump.age"), "x");
      return ["jarvis.dump.age"];
    }
  };
}

const GOOD_REPORT = { exitCode: 0, report: { ok: true, stage: "complete", databases: [{ database: "jarvis", ok: true, tables_restored: 12, total_rows_expected: 340 }] } };

/** Ekte filsystem (temp), falsk klokke, falsk backup/verify/sink/heartbeat - samme mønster som schedule-tick-testene. */
function harness({ flags = {}, env = {}, sink = fakeSink(), identity = true, onHeartbeatStart = null } = {}) {
  const out = tempDir("ops2b-out-");
  let current = new Date(T0);
  const now = () => new Date(current);
  const identityFile = join(tempDir("ops2b-id-"), "identity.txt");
  writeFileSync(identityFile, "identity placeholder\n");
  const exportDir = tempDir("ops2b-export-");
  const baseEnv = { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT, JARVIS_DB_ADMIN_PASSWORD: "test-admin-pw-12345", ...(identity ? { JARVIS_BACKUP_VERIFY_IDENTITY_FILE: identityFile } : {}), ...env };
  const config = loadScheduleConfig({ out, mode: "direct", "status-export-dir": exportDir, ...flags }, baseEnv);
  const logs = [];
  const h = {
    out, config, logs, sink, env: baseEnv, verifyResult: null, verifyError: null, catalogMaxBytes: undefined, materialize: () => "{}", now,
    advance: (ms) => { current = new Date(current.getTime() + ms); },
    status: () => readStatusFile(config.statusFile).status,
    statusBytes: () => readFileSync(config.statusFile, "utf8"),
    exportBytes: () => readFileSync(join(exportDir, "backup-status.json"), "utf8"),
    exported: () => JSON.parse(readFileSync(join(exportDir, "backup-status.json"), "utf8")),
    catalogFile: join(config.stateDir, CATALOG_FILE),
    lines: () => (existsSync(join(config.stateDir, CATALOG_FILE)) ? readFileSync(join(config.stateDir, CATALOG_FILE), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    kinds: () => h.lines().map((l) => l.kind),
    tick: () => runTick(config, buildDefaultDeps(config, baseEnv, {
      now,
      log: (level, event, fields) => logs.push({ level, event, ...fields }),
      sink: h.sink,
      backup: async () => ({ name: makeSet(out, now()).name }),
      verify: async () => {
        if (h.verifyError) throw h.verifyError;
        return h.verifyResult ?? GOOD_REPORT;
      },
      heartbeat: {
        configured: false,
        start: async () => { onHeartbeatStart?.(h); return { ok: true }; },
        success: async () => ({ ok: true }),
        fail: async () => ({ ok: true }),
        last: () => ({ last_ping_at: null, last_ping_kind: null, last_ping_ok: null, last_error_code: null })
      },
      prepareSet: (dir, opts) => prepareSetForOffsite(dir, { ...opts, encryptManifest: fakeEncryptManifest }),
      materializeManifest: async (dir) => { writeFileSync(join(dir, "manifest.json"), h.materialize(dir)); return true; },
      catalogMaxBytes: h.catalogMaxBytes
    }), baseEnv)
  };
  return h;
}

const catalogOn = { JARVIS_BACKUP_CATALOG: "on" };
/** Et konfigurert off-site-mål (adapteren injiseres likevel): da vet tikket hvilket mål listingen gjelder. */
const localTarget = () => ({ JARVIS_BACKUP_OFFSITE_TARGET: "local", JARVIS_BACKUP_OFFSITE_LOCAL_DIR: tempDir("ops2b-target-") });
/** En status som har kjørt før (ellers pauses retensjonen til et bevis er registrert). */
function ranBefore(h) {
  const st = emptyStatus();
  st.created_at = new Date(T0.getTime() - 60 * D).toISOString();
  st.last_tick_at = new Date(T0.getTime() - 15 * 60_000).toISOString();
  mkdirSync(dirname(h.config.statusFile), { recursive: true });
  writeFileSync(h.config.statusFile, JSON.stringify(st));
}

describe("OPS2b tikk: flagg AV = uendret (ingen katalogfil, ingen ny nøkkel, byte-likt)", () => {
  it("usatt, «off» og en ukjent verdi gir byte-like status- og eksportfiler og ingen katalogfil; kun den ukjente verdien meldes", async () => {
    const results = [];
    for (const env of [{}, { JARVIS_BACKUP_CATALOG: "off" }, { JARVIS_BACKUP_CATALOG: "true" }]) {
      const h = harness({ env });
      const r = await h.tick();
      expect(r.exitCode).toBe(0);
      expect(r.actions).toEqual(["backup", "offsite", "verify"]);
      expect(existsSync(h.catalogFile)).toBe(false);
      results.push({ status: h.statusBytes(), exported: h.exportBytes(), result: JSON.stringify(r), warned: h.logs.filter((l) => l.event === "catalog_flag_invalid").length });
    }
    expect(results[1].status).toBe(results[0].status);
    expect(results[1].exported).toBe(results[0].exported);
    expect(results[2].status).toBe(results[0].status);
    expect(results[2].exported).toBe(results[0].exported);
    expect(results[2].result).toBe(results[0].result);
    expect(results.map((r) => r.warned)).toEqual([0, 0, 1]);
    // Eksakt de gamle nøklene - og ingenting om katalogen noe sted.
    expect(Object.keys(JSON.parse(results[0].status))).toEqual(["schema", "created_at", "updated_at", "last_tick_at", "backup", "retention", "offsite", "restore_verify", "heartbeat"]);
    expect(Object.keys(JSON.parse(results[0].exported))).toEqual(["schema", "generated_at", "first_seen_at", "last_tick_at", "backup", "offsite", "restore_verify", "heartbeat"]);
    expect(results[0].status + results[0].exported).not.toMatch(/catalog/);
  });

  it("status med et gammelt catalog_head beholdes urørt når flagget er AV, og katalogen røres ikke", async () => {
    const h = harness({ env: catalogOn });
    await h.tick();
    const head = h.status().catalog_head;
    const before = readFileSync(h.catalogFile, "utf8");
    const off = loadScheduleConfig({ out: h.out, "state-dir": h.config.stateDir, mode: "direct" }, { ...h.env, JARVIS_BACKUP_CATALOG: "off" });
    h.advance(D);
    await runTick(off, buildDefaultDeps(off, h.env, { now: h.now, log: () => undefined, sink: h.sink, backup: async () => ({ name: makeSet(h.out, h.now()).name }), verify: async () => GOOD_REPORT, prepareSet: (d, o) => prepareSetForOffsite(d, { ...o, encryptManifest: fakeEncryptManifest }) }), h.env);
    expect(readFileSync(h.catalogFile, "utf8")).toBe(before);
    expect(h.status().catalog_head).toEqual(head);
  });
});

describe("OPS2b tikk: flagg PÅ", () => {
  it("ett tikk (backup, off-site, verifisering) gir set_created, offsite_confirmed, restore_verified; status får hodet, eksporten får LKG", async () => {
    const h = harness({ env: { ...catalogOn, ...localTarget() } });
    const r = await h.tick();
    expect(r.exitCode).toBe(0);
    expect(h.kinds()).toEqual(["set_created", "offsite_confirmed", "restore_verified"]);
    const [created, offsite, verified] = h.lines();
    const set = created.set;
    expect(offsite).toMatchObject({ set, detail: { adapter: "local", verification: "sha256" }, at: T0.toISOString() });
    expect(verified).toMatchObject({ set, manifest_sha256: created.manifest_sha256, detail: { source: "local", tables: 12, rows: 340 } });
    expect(created.manifest_sha256).toBe(sha(readFileSync(join(h.out, set, "manifest.json"))));
    expect(h.status().catalog_head).toEqual({ seq: 3, hash: verified.hash });
    expect(h.exported().catalog).toEqual({ state: "ok", restore_points: 1, last_known_good: { set, age_hours: 0, offsite: true }, head_seq: 3 });
    expect(readFileSync(h.catalogFile, "utf8")).not.toContain("identity");
  });

  it("neste tikk uten forfall skriver ingen nye linjer (idempotent) og holder LKG-alderen oppdatert i eksporten", async () => {
    const h = harness({ env: catalogOn });
    await h.tick();
    const before = readFileSync(h.catalogFile, "utf8");
    h.advance(2 * H);
    const r = await h.tick();
    expect(r.actions).toEqual([]);
    expect(readFileSync(h.catalogFile, "utf8")).toBe(before);
    expect(h.exported().catalog).toMatchObject({ state: "ok", last_known_good: { age_hours: 2 } });
  });

  it("flagget slått på for et system med eksisterende sett: alle får set_created (eldste først), ingen oppdiktede bekreftelser", async () => {
    const h = harness({ env: catalogOn, identity: false, sink: null });
    ranBefore(h);
    const a = makeSet(h.out, hoursAgo(T0, 50));
    const b = makeSet(h.out, hoursAgo(T0, 2));
    await h.tick();
    expect(h.kinds()).toEqual(["set_created", "set_created"]);
    expect(h.lines().map((l) => l.set)).toEqual([a.name, b.name]);
    expect(h.exported().catalog).toMatchObject({ state: "ok", restore_points: 2, last_known_good: null });
  });

  it("retensjon: hvert fjernet sett føres som pruned_local/retention (etter set_created)", async () => {
    const h = harness({ env: { ...catalogOn, JARVIS_BACKUP_RETAIN_DAYS: "30" }, identity: false, sink: null });
    ranBefore(h);
    const old = Array.from({ length: 12 }, (_, i) => makeSet(h.out, hoursAgo(T0, (60 - i) * 24)));
    const r = await h.tick();
    expect(r.retention.pruned).toBe(3);
    const pruned = h.lines().filter((l) => l.kind === "pruned_local");
    expect(pruned.map((l) => l.set)).toEqual(old.slice(0, 3).map((s) => s.name));
    expect(pruned.every((l) => l.detail.reason === "retention")).toBe(true);
    expect(pruned.every((l) => h.lines().findIndex((x) => x.kind === "set_created" && x.set === l.set) < l.seq - 1)).toBe(true);
    for (const s of old.slice(0, 3)) expect(existsSync(s.dir)).toBe(false);
  });

  it("off-site etterfyller eldre sett: hvert får offsite_confirmed; et sett som dukket opp etter katalog-åpningen føres også", async () => {
    let late = null;
    const h = harness({ env: catalogOn, identity: false, onHeartbeatStart: (x) => { late ??= makeSet(x.out, hoursAgo(T0, 0.5)); } });
    ranBefore(h);
    const older = [makeSet(h.out, hoursAgo(T0, 30)), makeSet(h.out, hoursAgo(T0, 2))];
    await h.tick();
    const confirmed = h.lines().filter((l) => l.kind === "offsite_confirmed").map((l) => l.set);
    expect(confirmed).toEqual([late.name, older[1].name, older[0].name]);
    expect(h.lines().filter((l) => l.kind === "set_created").map((l) => l.set)).toContain(late.name);
    expect(h.lines().findIndex((l) => l.kind === "set_created" && l.set === late.name)).toBeLessThan(h.lines().findIndex((l) => l.kind === "offsite_confirmed" && l.set === late.name));
  });

  it("en dom fra verifiseringen (avvik) føres som restore_failed; konfigurasjonsfeil og tidsavbrudd gjør ikke settet dårlig", async () => {
    const mismatch = harness({ env: catalogOn });
    mismatch.verifyResult = { exitCode: 1, report: { ok: false, stage: "restore", databases: [{ database: "jarvis", ok: false }] } };
    const r = await mismatch.tick();
    expect(r.failed).toEqual(["verify"]);
    expect(mismatch.lines().at(-1)).toMatchObject({ kind: "restore_failed", detail: { source: "local", code: "verify_mismatch" } });
    expect(mismatch.exported().catalog.last_known_good).toBeNull();
    const guard = harness({ env: catalogOn });
    guard.verifyResult = { exitCode: 1, report: { ok: false, stage: "scratch_guard", error: "scratch er ikke tom" } };
    await guard.tick();
    expect(guard.kinds()).toEqual(["set_created", "offsite_confirmed"]);
    const timeout = harness({ env: catalogOn });
    timeout.verifyError = new ScheduleError("verify_timeout", "for treg");
    await timeout.tick();
    expect(timeout.kinds()).toEqual(["set_created", "offsite_confirmed"]);
  });

  it("verifisering av et sett hentet off-site: manifest-SHA-en leses FØR arbeidsmappen fjernes", async () => {
    const h = harness({ env: { ...catalogOn, JARVIS_BACKUP_VERIFY_SOURCE: "offsite", JARVIS_BACKUP_OFFSITE_TARGET: "local", JARVIS_BACKUP_OFFSITE_LOCAL_DIR: tempDir("ops2b-target-") } });
    await h.tick();
    const verified = h.lines().find((l) => l.kind === "restore_verified");
    expect(verified).toMatchObject({ detail: { source: "offsite" }, manifest_sha256: sha("{}") });
  });

  it("en kvittering fra verifiserer-PC-en: suksess føres (external), og et FEIL-funn føres som restore_failed", async () => {
    const h = harness({ env: catalogOn, identity: false });
    ranBefore(h);
    const s = makeSet(h.out, hoursAgo(T0, 2));
    const report = (ok, finishedAt, code) => writeFileSync(join(h.config.stateDir, VERIFY_REPORT_FILE), JSON.stringify(buildVerifyReport({
      finished_at: finishedAt, ok, set: s.name, duration_s: 10, fetch_duration_s: 1, tables: 4, rows: 9, source: "offsite", error_code: code
    })));
    report(true, hoursAgo(T0, 1).toISOString(), null);
    await h.tick();
    expect(h.lines().find((l) => l.kind === "restore_verified")).toMatchObject({ set: s.name, detail: { source: "external", tables: 4, rows: 9 } });
    h.advance(H);
    report(false, h.now().toISOString(), "verify_integrity");
    h.advance(H);
    await h.tick();
    expect(h.lines().at(-1)).toMatchObject({ kind: "restore_failed", set: s.name, detail: { source: "external", code: "verify_integrity" } });
    expect(h.exported().catalog.last_known_good).toBeNull();
    const count = h.lines().length;
    h.advance(H);
    await h.tick(); // samme kvittering flettes ikke to ganger
    expect(h.lines()).toHaveLength(count);
  });

  it("en kvittering om konfigurasjonsfeil fra PC-en føres ikke som dom om settet", async () => {
    const h = harness({ env: catalogOn, identity: false });
    ranBefore(h);
    const s = makeSet(h.out, hoursAgo(T0, 2));
    writeFileSync(join(h.config.stateDir, VERIFY_REPORT_FILE), JSON.stringify(buildVerifyReport({
      finished_at: hoursAgo(T0, 1).toISOString(), ok: false, set: s.name, duration_s: 1, fetch_duration_s: 1, tables: 0, rows: 0, source: "offsite", error_code: "verify_config_invalid"
    })));
    await h.tick();
    expect(h.kinds()).not.toContain("restore_failed");
  });
});

describe("OPS2b tikk: brutt katalog velter aldri backupen", () => {
  const breakers = [
    ["avkortet hale", "catalog_truncated", (h, lines) => writeFileSync(h.catalogFile, `${lines.slice(0, -1).join("\n")}\n`)],
    ["redigert linje", "catalog_hash_mismatch", (h, lines) => writeFileSync(h.catalogFile, `${[lines[0].replace(/"at":"[^"]*"/, '"at":"2020-01-01T00:00:00.000Z"'), ...lines.slice(1)].join("\n")}\n`)],
    ["borte fil", "catalog_truncated", (h) => writeFileSync(h.catalogFile, "")]
  ];
  for (const [label, problem, breakIt] of breakers) {
    it(`${label}: backupen lykkes (exit 0), ingen ny linje, eksporten sier broken, hodet står`, async () => {
      const h = harness({ env: catalogOn });
      await h.tick();
      const head = h.status().catalog_head;
      breakIt(h, readFileSync(h.catalogFile, "utf8").split("\n").filter(Boolean));
      const damaged = readFileSync(h.catalogFile, "utf8");
      h.advance(D + H);
      const r = await h.tick();
      expect(r.exitCode).toBe(0);
      expect(r.actions).toContain("backup");
      expect(readFileSync(h.catalogFile, "utf8")).toBe(damaged);
      expect(h.status().catalog_head).toEqual(head);
      expect(h.exported().catalog).toEqual({ state: "broken", restore_points: null, last_known_good: null, head_seq: null, problem });
      expect(h.logs.filter((l) => l.level === "error" && l.event === "catalog_broken").length).toBeGreaterThan(0);
    });
  }

  it("brutt katalog på et tikk uten forfall logges stille (debug)", async () => {
    const h = harness({ env: catalogOn });
    await h.tick();
    writeFileSync(h.catalogFile, "");
    h.logs.length = 0;
    h.advance(H);
    const r = await h.tick();
    expect(r.actions).toEqual([]);
    expect(h.logs.filter((l) => l.event === "catalog_broken").map((l) => l.level)).toEqual(["debug"]);
  });

  it("en off-site-feil gir ingen offsite_confirmed (kun bekreftede kopier føres)", async () => {
    const h = harness({ env: catalogOn, identity: false });
    h.sink.state.failWith = new OffsiteError("offsite_failed", "disken er borte");
    const r = await h.tick();
    expect(r.failed).toEqual(["offsite"]);
    expect(h.kinds()).toEqual(["set_created"]);
  });
});

// Et FEILET verifikat fra PC-en når alltid katalogen, også når statusen ikke lenger bærer det.
describe("OPS2b fiks: PC-ens FEIL-funn føres rett fra kvitteringen", () => {
  it("eldre enn et nyere forsøk (statusen tar den ikke): føres likevel, og settet mister «siste kjente gode»", async () => {
    const h = harness({ env: catalogOn });
    await h.tick(); // A verifisert lokalt
    const name = h.lines()[0].set;
    writeFileSync(join(h.config.stateDir, VERIFY_REPORT_FILE), JSON.stringify(buildVerifyReport({
      finished_at: new Date(T0.getTime() + H).toISOString(), ok: false, set: name, duration_s: 1, fetch_duration_s: 1, tables: 0, rows: 0, source: "offsite", error_code: "verify_mismatch"
    })));
    const st = h.status();
    st.restore_verify.last_attempt_at = new Date(T0.getTime() + 2 * H).toISOString(); // et nyere forsøk på NAS-en (et annet sett)
    writeFileSync(h.config.statusFile, JSON.stringify(st));
    h.advance(3 * H);
    await h.tick();
    expect(h.lines().at(-1)).toMatchObject({ kind: "restore_failed", set: name, detail: { source: "external", code: "verify_mismatch" } });
    expect(h.exported().catalog.last_known_good).toBeNull();
  });

  it("en egen feilet verifisering føres én gang (samme tidspunkt som egen kvittering)", async () => {
    const h = harness({ env: catalogOn });
    h.verifyResult = { exitCode: 1, report: { ok: false, stage: "restore", databases: [{ database: "jarvis", ok: false }] } };
    await h.tick();
    h.advance(H);
    await h.tick();
    expect(h.kinds().filter((k) => k === "restore_failed")).toEqual(["restore_failed"]);
  });
});

// Kun et positivt funn om innholdet er en DOM om settet. En feil i selve verifiseringen sier ingenting om settet og fører aldri `restore_failed`: lokalt, off-site, ved
// gjenoppbygging eller på NAS-en (som leser kvitteringen).
describe("OPS2b: en feil i verifiseringen er aldri en dom om et sett", () => {
  const VERDICT_RECEIPT_CODES = ["verify_integrity", "verify_mismatch"];
  const failures = (h) => h.lines().filter((l) => l.kind === "restore_failed");
  const receiptPath = (h) => join(h.config.stateDir, VERIFY_REPORT_FILE);
  const receipt = (h) => JSON.parse(readFileSync(receiptPath(h), "utf8"));
  const report = (stage, extra = {}) => ({ exitCode: 1, report: { ok: false, stage, databases: [], ...extra } });
  /** Verifisering fra off-site: det dekrypterte manifestet er det samme som det lokale (som i drift). */
  const offsiteHarness = () => {
    const h = harness({ env: { ...catalogOn, JARVIS_BACKUP_VERIFY_SOURCE: "offsite", ...localTarget() } });
    h.materialize = (dir) => readFileSync(join(h.out, basename(dir), "manifest.json"));
    return h;
  };

  /** A verifiseres OK; 8 døgn senere tas B og verifiseringen feiler (`breakIt`); 15 min senere leser tikket kvitteringen (uten ny verifisering). */
  async function secondVerifyFails(h, breakIt) {
    await h.tick();
    const a = h.lines()[0].set;
    h.advance(8 * D);
    breakIt(h);
    const second = await h.tick();
    expect(second.failed).toContain("verify");
    const b = h.lines().findLast((l) => l.kind === "set_created").set;
    h.verifyError = null;
    h.verifyResult = null;
    h.sink.state.failWith = null;
    h.sink.state.fetchFails = false;
    h.advance(H / 4);
    await h.tick();
    return { a, b };
  }

  const INFRASTRUCTURE_LOCAL = [
    ["verktøyet krasjer", (h) => { h.verifyError = new Error("docker daemon not available"); }],
    ["verktøyet gir ingen rapport", (h) => { h.verifyError = new ScheduleError("verify_failed", "restore-verifisering ga ingen rapport (exit 125)"); }],
    ["restore-steget feiler (feil privatnøkkel eller full scratch-disk)", (h) => { h.verifyResult = report("restore", { error: "age: no identity matched" }); }],
    ["isolasjonsskriptet kan ikke kjøres", (h) => { h.verifyResult = report("isolation", { databases: [{ database: "jarvis", ok: true, isolation: { ok: false, error: "isolasjonsskriptet feilet" } }] }); }],
    ["ok-rapport med exit-kode ≠ 0", (h) => { h.verifyResult = { exitCode: 1, report: { ok: true, stage: "complete", databases: [] } }; }]
  ];
  for (const [label, breakIt] of INFRASTRUCTURE_LOCAL) {
    it(`lokalt, ${label}: ingen restore_failed, A er fortsatt siste kjente gode, kvitteringen navngir B uten dom-kode`, async () => {
      const h = harness({ env: catalogOn });
      const { a, b } = await secondVerifyFails(h, breakIt);
      expect(failures(h)).toEqual([]);
      expect(h.exported().catalog.last_known_good).toMatchObject({ set: a });
      expect(receipt(h)).toMatchObject({ ok: false, set: b });
      expect(VERDICT_RECEIPT_CODES).not.toContain(receipt(h).error_code);
      expect(h.status().restore_verify.state).toBe("failed"); // feilen meldes fortsatt
    });
  }

  const INFRASTRUCTURE_OFFSITE = [
    ["det nyeste settet mangler i off-site-målet", (h) => { h.sink.state.failWith = new OffsiteError("offsite_failed", "disken er borte"); }],
    ["henting fra off-site feiler", (h) => { h.sink.state.fetchFails = true; }],
    ["den hentede kopien mangler filer (plass-taket eller pågående opplasting)", (h) => { h.verifyResult = report("integrity", { integrity: [{ file: "infisical.dump.age", ok: false }] }); }]
  ];
  for (const [label, breakIt] of INFRASTRUCTURE_OFFSITE) {
    it(`off-site, ${label}: ingen restore_failed og A er fortsatt siste kjente gode`, async () => {
      const h = offsiteHarness();
      const { a } = await secondVerifyFails(h, breakIt);
      expect(failures(h)).toEqual([]);
      expect(h.exported().catalog.last_known_good).toMatchObject({ set: a });
      expect(VERDICT_RECEIPT_CODES).not.toContain(receipt(h).error_code);
    });
  }

  it("off-site, henting feiler: kvitteringen navngir settet som ble forsøkt (B) og bærer ingen tall fra forrige kjøring", async () => {
    const h = offsiteHarness();
    const { b } = await secondVerifyFails(h, (x) => { x.sink.state.fetchFails = true; });
    expect(receipt(h)).toMatchObject({ ok: false, set: b, error_code: "verify_failed", duration_s: null, fetch_duration_s: null, tables: null, rows: null });
  });

  const isolated = (finding) => (h) => { h.verifyResult = report("isolation", { databases: [{ database: "jarvis", ok: true, isolation: { ok: false, ...finding } }] }); };
  /** [navn, feil, koden i katalogen, kvitteringens kodefelter]. Isolasjonsbrudd har ingen egen feilkode: `error_code` er uendret og dommen står i `verdict`. */
  const VERDICTS = [
    ["ugyldig manifest", (h) => { h.verifyResult = report("manifest", { error: "manifest.json har ugyldig form" }); }, "verify_integrity", { error_code: "verify_integrity" }],
    ["avviste roller i globals", (h) => { h.verifyResult = report("globals", { error: "ukjent setning" }); }, "verify_integrity", { error_code: "verify_integrity" }],
    ["en fil avviker fra sjekksummen", (h) => { h.verifyResult = report("integrity"); }, "verify_integrity", { error_code: "verify_integrity" }],
    ["radavvik etter at et senere steg stoppet", (h) => { h.verifyResult = report("restore", { databases: [{ database: "jarvis", ok: false }] }); }, "verify_mismatch", { error_code: "verify_mismatch" }],
    ["isolasjonsbrudd", isolated({ violations_total: 2 }), "verify_mismatch", { error_code: "verify_failed", verdict: "verify_mismatch" }],
    ["isolasjonsskriptet avbrøt på et funn", isolated({ stage: "event_trigger", error: "hendelsestrigger" }), "verify_mismatch", { error_code: "verify_failed", verdict: "verify_mismatch" }]
  ];
  for (const [label, breakIt, code, fields] of VERDICTS) {
    it(`en ekte dom (${label}) føres én gang på B, med ${code} i katalogen`, async () => {
      const h = harness({ env: catalogOn });
      const { b } = await secondVerifyFails(h, breakIt);
      expect(failures(h).map((l) => [l.set, l.detail])).toEqual([[b, { source: "local", code }]]);
      expect(receipt(h)).toMatchObject({ ok: false, set: b, ...fields });
      expect(Object.hasOwn(receipt(h), "verdict")).toBe(fields.verdict !== undefined);
    });
  }

  it("off-site: en hentet fil som finnes, men avviker, er en dom (source offsite)", async () => {
    const h = offsiteHarness();
    const { b } = await secondVerifyFails(h, (x) => { x.verifyResult = report("integrity", { integrity: [{ file: "jarvis.dump.age", ok: false }, { file: "infisical.dump.age", ok: false }] }); });
    expect(failures(h).map((l) => [l.set, l.detail])).toEqual([[b, { source: "offsite", code: "verify_integrity" }]]);
    expect(receipt(h)).toMatchObject({ set: b, error_code: "verify_integrity" });
  });

  const freshRebuild = (h) => {
    const file = join(tempDir("ops2b-rebuild-"), CATALOG_FILE);
    const result = rebuildCatalog({
      file, head: null, outDir: h.out, sets: listCompleteSets(h.out, { nowMs: h.now().getTime() }), status: h.status(),
      peerReport: readPeerVerifyReport(h.config.stateDir), now: h.now, acceptLost: true
    });
    expect(result.ok).toBe(true);
    return readCatalog(file).entries.filter((e) => e.kind === "restore_failed");
  };

  it("gjenoppbygging (tom katalog, samme status og kvittering): en infrastrukturfeil fører ingen dom, en ekte dom kommer tilbake", async () => {
    const infra = harness({ env: catalogOn });
    await secondVerifyFails(infra, (x) => { x.verifyError = new Error("docker daemon not available"); });
    expect(freshRebuild(infra)).toEqual([]);
    for (const [breakIt, code] of [[(x) => { x.verifyResult = report("manifest"); }, "verify_integrity"], [isolated({ violations_total: 2 }), "verify_mismatch"]]) {
      const bad = harness({ env: catalogOn });
      const { b } = await secondVerifyFails(bad, breakIt);
      expect(freshRebuild(bad).map((e) => [e.set, e.detail.code])).toEqual([[b, code]]);
    }
  });

  /** NAS-en: uten privatnøkkel, med de samme to settene, og PC-ens kvittering kopiert inn i state-mappen. */
  async function nasTick(copyReceipt) {
    const nas = harness({ env: catalogOn, identity: false });
    ranBefore(nas);
    makeSet(nas.out, T0);
    makeSet(nas.out, new Date(T0.getTime() + 8 * D));
    nas.advance(8 * D + H);
    mkdirSync(nas.config.stateDir, { recursive: true });
    copyReceipt(receiptPath(nas));
    await nas.tick();
    return nas;
  }

  it("fra PC til NAS: PC-ens infrastrukturfeil fører ingen dom på NAS-en, men meldes der; en ekte dom føres, og feilkoden NAS-en melder er uendret", async () => {
    const cases = [
      [(x) => { x.verifyError = new Error("docker daemon not available"); }, [], "verify_failed"],
      [(x) => { x.verifyResult = report("manifest"); }, ["verify_integrity"], "verify_integrity"],
      [isolated({ violations_total: 2 }), ["verify_mismatch"], "verify_failed"]
    ];
    for (const [breakIt, recorded, shown] of cases) {
      const pc = harness({ env: catalogOn });
      await secondVerifyFails(pc, breakIt);
      const nas = await nasTick((target) => writeFileSync(target, readFileSync(receiptPath(pc))));
      expect(failures(nas).map((l) => l.detail.code)).toEqual(recorded);
      expect(nas.status().restore_verify).toMatchObject({ state: "failed", reported_by: "external_verifier", last_error_code: shown });
    }
  });

  it("kvitteringskoder uten dom (også en eldre verifiserer sin verify_failed) føres aldri; integritet og avvik føres", async () => {
    const written = (code, verdict) => (target) => writeFileSync(target, JSON.stringify({
      ...buildVerifyReport({ finished_at: new Date(T0.getTime() + 8 * D).toISOString(), ok: false, set: nameOf(8 * D), duration_s: 1, source: "offsite", error_code: code }),
      ...(verdict === undefined ? {} : { verdict })
    }));
    for (const code of ["verify_failed", "verify_timeout", "verify_config_invalid", "internal_error", null]) {
      expect(failures(await nasTick(written(code))), String(code)).toEqual([]);
    }
    for (const code of VERDICT_RECEIPT_CODES) expect(failures(await nasTick(written(code))).map((l) => l.detail.code), code).toEqual([code]);
    for (const verdict of ["verify_failed", "verify_timeout", "noe annet", true]) {
      expect(failures(await nasTick(written("verify_failed", verdict))), String(verdict)).toEqual([]);
    }
  });
});

describe("OPS2b: taket meldes i loggen", () => {
  it("ett warn per tikk ved near_limit (også uten forfall) og full når neste linje ikke får plass; ingenting under taket", async () => {
    const h = harness({ env: catalogOn });
    await h.tick();
    for (let day = 0; day < 4; day += 1) {
      h.advance(D + H);
      await h.tick();
    }
    const warns = () => h.logs.filter((l) => l.event === "catalog_capacity").map((l) => [l.level, l.warning]);
    expect(warns()).toEqual([]);
    const size = statSync(h.catalogFile).size;
    const longest = Math.max(...readFileSync(h.catalogFile, "utf8").split("\n").map((l) => Buffer.byteLength(l) + 1));
    const idle = async (maxBytes) => {
      h.catalogMaxBytes = maxBytes;
      h.advance(H / 4);
      expect((await h.tick()).actions).toEqual([]);
    };
    await idle(size + longest + 1);
    expect(warns()).toEqual([["warn", "near_limit"]]);
    expect(h.exported().catalog.warning).toBe("near_limit");
    await idle(size + 1);
    expect(warns()).toEqual([["warn", "near_limit"], ["warn", "full"]]);
    expect(h.exported().catalog.warning).toBe("full");
    const off = harness();
    await off.tick();
    expect(off.logs.filter((l) => l.event === "catalog_capacity")).toEqual([]);
  });
});

// Et punkt som bare finnes off-site vises som tilgjengelig kun når kopien faktisk er SETT i det gjeldende målet.
describe("OPS2b fiks: restore-punkter off-site bare når kopien er sett", () => {
  it("listingen feiler: den forrige gjelder til den er for gammel; borte fra målet: punktet teller ikke", async () => {
    const h = harness({ env: { ...catalogOn, ...localTarget() } });
    await h.tick(); // A tatt, sendt og verifisert
    const first = h.lines()[0].set;
    const catalog = () => h.exported().catalog;
    const later = async (ms) => { h.advance(ms); await h.tick(); };
    rmSync(join(h.out, first), { recursive: true }); // borte lokalt
    await later(D + H); // B tatt og sendt; listingen viser A
    expect(catalog()).toMatchObject({ restore_points: 2, last_known_good: { set: first, offsite: true } });
    h.sink.state.listFails = true;
    await later(D + H);
    expect(catalog()).toMatchObject({ restore_points: 3, last_known_good: { set: first } });
    await later(3 * D); // den forrige listingen er eldre enn 3 intervaller: ukjent
    expect(catalog()).toMatchObject({ restore_points: 3, last_known_good: null });
    h.sink.state.listFails = false;
    h.sink.state.remote.delete(first);
    await later(D + H);
    expect(catalog()).toMatchObject({ restore_points: 4, last_known_good: null });
  });

  it("bytte av off-site-mål: den gamle listingen gjelder ikke for det nye", async () => {
    const h = harness({ env: { ...catalogOn, ...localTarget() } });
    await h.tick();
    const first = h.lines()[0].set;
    const moved = loadScheduleConfig({ out: h.out, "state-dir": h.config.stateDir, "status-export-dir": h.config.exportDir, mode: "direct" }, { ...h.env, JARVIS_BACKUP_OFFSITE_LOCAL_DIR: tempDir("ops2b-moved-") });
    h.advance(H);
    await runTick(moved, buildDefaultDeps(moved, h.env, { now: h.now, log: () => undefined, sink: h.sink, backup: async () => ({ name: makeSet(h.out, h.now()).name }), verify: async () => GOOD_REPORT }), h.env);
    expect(h.exported().catalog.last_known_good).toMatchObject({ set: first, offsite: false });
    h.advance(H);
    await h.tick();
    expect(h.exported().catalog.last_known_good).toMatchObject({ set: first, offsite: true });
  });
});
