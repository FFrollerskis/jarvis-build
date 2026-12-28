import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_FILE, openCatalogRecorder, readCatalog } from "../lib/catalog.mjs";
import { loadScheduleConfig } from "../lib/config.mjs";
import { ConfigError } from "../lib/env.mjs";
import { acquireLock } from "../lib/lock.mjs";
import { offsiteBackfillFilter, offsiteSetsToPrune, parseOffsiteRetention, runOffsiteRetention } from "../lib/offsite-retention.mjs";
import { LOCAL_MARKER, OffsiteError, createOffsiteSink, parseOffsiteConfig, prepareSetForOffsite, rclonePurgeArgs } from "../lib/offsite.mjs";
import { EXIT, buildDefaultDeps, listCompleteSets, runTick } from "../lib/schedule.mjs";
import { emptyStatus, readStatusFile } from "../lib/state.mjs";
import { EXIT as CLI_EXIT, main } from "../lifecycle.mjs";
import { RECIPIENT, cleanupTempDirs, fakeEncryptManifest, hoursAgo, makeSet, stampOf, tempDir } from "./helpers.mjs";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

const T0 = new Date("2026-10-09T02:00:00.000Z");
const H = 3_600_000;
const D = 24 * H;
const at = (hoursBack) => hoursAgo(T0, hoursBack);
const nameAt = (hoursBack) => `jarvis-backup-${stampOf(at(hoursBack))}`;
const days = (n) => 24 * n;
const names = (...list) => list.map((d) => nameAt(days(d)));

/** En off-site-adapter i minnet med `remove` (alle kall registreres; ingenting slettes utenfor `state.remote`). */
function memorySink({ remote = [] } = {}) {
  const state = { remote: new Set(remote), lists: 0, removes: [], verifies: [], pushes: [], failPush: null, failList: false, failVerify: false, failRemove: null, hangRemove: false, release: null };
  return {
    state, adapter: "local", label: "local:fake",
    list: async () => {
      state.lists += 1;
      if (state.failList) throw new OffsiteError("offsite_failed", "list feilet");
      return [...state.remote].sort();
    },
    push: async (prepared) => {
      if (state.failPush) throw state.failPush;
      state.pushes.push(prepared.name);
      state.remote.add(prepared.name);
      return { verification: "sha256", files: prepared.files.length, bytes: prepared.bytes };
    },
    verify: async (prepared) => {
      state.verifies.push(prepared.name);
      if (state.failVerify) throw new OffsiteError("offsite_failed", "avvik");
      return { verification: "sha256", files: prepared.files.length, bytes: prepared.bytes };
    },
    remove: async (name) => {
      if (state.hangRemove) await new Promise((resolve) => { state.release = resolve; });
      if (state.failRemove === name) throw new OffsiteError("offsite_failed", "remove feilet");
      state.removes.push(name);
      return { removed: state.remote.delete(name) };
    },
    fetch: async () => []
  };
}

describe("OPS2b A2 konfig: av til eieren setter antall dager, `plan` til `apply` velges", () => {
  it("usatt = av; satt = plan med 7 nyeste; apply og antall må velges eksplisitt", () => {
    expect(parseOffsiteRetention({})).toBeNull();
    expect(parseOffsiteRetention({ JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "3", JARVIS_BACKUP_OFFSITE_PRUNE: "apply" })).toBeNull();
    expect(parseOffsiteRetention({ JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "90" })).toEqual({ retainDays: 90, keepNewest: 7, mode: "plan" });
    expect(parseOffsiteRetention({ JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "90", JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "2", JARVIS_BACKUP_OFFSITE_PRUNE: "apply" })).toEqual({ retainDays: 90, keepNewest: 2, mode: "apply" });
  });

  it("ugyldige verdier kastes (aldri stille tolket): modus, dager 0/3651/tekst, færre enn 2 nyeste", () => {
    const base = { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "30" };
    for (const env of [
      { ...base, JARVIS_BACKUP_OFFSITE_PRUNE: "APPLY" }, { ...base, JARVIS_BACKUP_OFFSITE_PRUNE: "yes" },
      { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "0" }, { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "3651" }, { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "tretti" },
      { ...base, JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "1" }
    ]) expect(() => parseOffsiteRetention(env), JSON.stringify(env)).toThrow(ConfigError);
  });

  it("loadScheduleConfig: en skrivefeil stopper ikke backupen (lagret feil, av); tikkbudsjettet får ett ekstra off-site-steg KUN når retensjonen er satt", () => {
    const out = tempDir("ops2b-cfg-");
    const offsite = { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis", JARVIS_BACKUP_OFFSITE_TIMEOUT_MINUTES: "10" };
    const load = (env) => loadScheduleConfig({ out }, { ...offsite, ...env });
    const bad = load({ JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "x" });
    expect(bad.offsiteRetention).toBeNull();
    expect(bad.offsiteRetentionError).toContain("JARVIS_BACKUP_OFFSITE_RETAIN_DAYS");
    const off = load({});
    expect(off).toMatchObject({ offsiteRetention: null, offsiteRetentionError: null });
    const on = load({ JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "30" });
    expect(on.tickBudgetMs - off.tickBudgetMs).toBe(10 * 60_000);
  });
});

describe("OPS2b A2 utvalget (ren funksjon)", () => {
  const select = (list, more = {}) => offsiteSetsToPrune({ names: list, retainDays: 7, keepNewest: 2, nowMs: T0.getTime(), maxPerRun: 100, ...more });

  it("eldste først; bare ekte, daterte settnavn teller; fremtidsdaterte navn er verken «nyeste» eller slettbare", () => {
    const planted = ["jarvis-backup-99999999T999999Z", `jarvis-backup-${stampOf(new Date(T0.getTime() + 30 * D))}`, "jarvis-backup-notes", "other-folder", ".incoming-x", "jarvis-backup-20260101T000000Z-copy"];
    expect(select([...names(40, 10, 30), nameAt(1), nameAt(2), ...planted])).toEqual(names(40, 30, 10));
    // et plantet fremtidsnavn tar ikke en «behold»-plass: uten filteret ville det 10 dager gamle settet blitt slettbart
    expect(select([...names(40, 30, 10), nameAt(1), planted[1]])).toEqual(names(40, 30));
  });

  it("de N nyeste beholdes alltid - og aldri færre enn 2, uansett hva som bes om", () => {
    const all = names(50, 40, 30, 20);
    expect(select(all, { keepNewest: 3 })).toEqual(names(50));
    for (const keepNewest of [2, 1, 0]) expect(select(all, { keepNewest }), String(keepNewest)).toEqual(names(50, 40));
    expect(select(names(100, 90))).toEqual([]);
  });

  it("strengt eldre enn retainDays; vernede utelates; duplikater teller ikke to ganger; taket er 3 og tar de eldste", () => {
    expect(select([...names(30, 1, 2), nameAt(days(7))])).toEqual(names(30));
    expect(select([...names(30, 20, 10, 1, 2)], { protect: names(30) })).toEqual(names(20, 10));
    expect(select([...names(30, 1, 1), ...names(30)])).toEqual([]); // to unike nyeste = alt
    const many = names(60, 50, 40, 30, 20, 1, 2);
    expect(offsiteSetsToPrune({ names: many, retainDays: 7, keepNewest: 2, nowMs: T0.getTime() })).toEqual(names(60, 50, 40));
  });

  it("etterfyllingsfilteret: innenfor vinduet eller blant de N nyeste lokale; alt annet sendes ikke tilbake", () => {
    const sets = names(40, 30, 20, 3, 0).map((name) => ({ name }));
    const wanted = offsiteBackfillFilter(sets, { retainDays: 7, keepNewest: 3, nowMs: T0.getTime() });
    expect(sets.filter(wanted).map((s) => s.name)).toEqual(names(20, 3, 0));
  });
});

describe("OPS2b A2 adapterne: `remove` på ETT eksakt sett", () => {
  const localSetup = () => {
    const root = tempDir("ops2b-sink-");
    const target = join(root, "target");
    const source = join(root, "source");
    mkdirSync(target);
    mkdirSync(source);
    writeFileSync(join(target, LOCAL_MARKER), "");
    const sink = createOffsiteSink({ adapter: "local", dir: target, allowSameDevice: true, timeoutMs: 30_000 }, { sourceDir: source });
    return { root, target, source, sink };
  };

  it("lokal sti: fjerner settkatalogen med innholdet; et sett som ikke finnes er ikke en feil", async () => {
    const { target, sink } = localSetup();
    const set = makeSet(target, at(48));
    const other = makeSet(target, at(24));
    await expect(sink.remove(set.name)).resolves.toEqual({ removed: true });
    expect(existsSync(set.dir)).toBe(false);
    expect(existsSync(other.dir)).toBe(true);
    await expect(sink.remove(set.name)).resolves.toEqual({ removed: false });
  });

  it("lokal sti: symlenke eller fil med settnavn røres ALDRI, ugyldig navn avvises, og uten markørfil slettes ingenting", async () => {
    const { root, target, sink } = localSetup();
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const precious = makeSet(elsewhere, at(48));
    symlinkSync(precious.dir, join(target, precious.name));
    await expect(sink.remove(precious.name)).rejects.toMatchObject({ code: "offsite_ineligible" });
    expect(readdirSync(precious.dir).length).toBeGreaterThan(0);
    const fileName = nameAt(72);
    writeFileSync(join(target, fileName), "keep");
    await expect(sink.remove(fileName)).rejects.toMatchObject({ code: "offsite_ineligible" });
    expect(readFileSync(join(target, fileName), "utf8")).toBe("keep");
    for (const bad of ["../x", "jarvis-backup-notes", "", `${nameAt(1)}/../..`]) await expect(sink.remove(bad), bad).rejects.toMatchObject({ code: "offsite_ineligible" });

    const noMarker = join(root, "unmarked");
    mkdirSync(noMarker);
    const inside = makeSet(noMarker, at(48));
    const unmarked = createOffsiteSink({ adapter: "local", dir: noMarker, allowSameDevice: true, timeoutMs: 30_000 }, { sourceDir: join(root, "source") });
    await expect(unmarked.remove(inside.name)).rejects.toBeInstanceOf(OffsiteError);
    expect(existsSync(inside.dir)).toBe(true);
  });

  const rcloneWith = (responses) => {
    const calls = [];
    const run = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: null, ...(responses.shift() ?? {}) };
    };
    return { calls, sink: createOffsiteSink({ adapter: "rclone", remote: "mitt-b2:jarvis/backups", timeoutMs: 600_000 }, { run, sourceDir: "/x" }) };
  };

  it("rclone: `purge` av NØYAKTIG <remote>/<sett> (aldri sync/delete); exit 3 = alt borte; annen feil kaster; ugyldig navn starter ingen prosess", async () => {
    const name = nameAt(48);
    const ok = rcloneWith([{}]);
    await expect(ok.sink.remove(name)).resolves.toEqual({ removed: true });
    expect(ok.calls).toEqual([["rclone", ...rclonePurgeArgs({ remote: "mitt-b2:jarvis/backups", setName: name })]]);
    expect(ok.calls[0]).toEqual(["rclone", "purge", "--contimeout", "30s", "--timeout", "10m", "--retries", "3", `mitt-b2:jarvis/backups/${name}`]);
    await expect(rcloneWith([{ code: 3 }]).sink.remove(name)).resolves.toEqual({ removed: false });
    await expect(rcloneWith([{ code: 1, stderr: "boom" }]).sink.remove(name)).rejects.toBeInstanceOf(OffsiteError);
    const bad = rcloneWith([{}]);
    await expect(bad.sink.remove("jarvis-backup-x")).rejects.toMatchObject({ code: "offsite_ineligible" });
    expect(bad.calls).toEqual([]);
  });

  it("rsync_ssh har ingen `remove` (utsatt: apply sier unsupported)", () => {
    const sink = createOffsiteSink(parseOffsiteConfig({ JARVIS_BACKUP_OFFSITE_SSH: "backup@annen-vert.lan:/srv/jarvis" }), { run: async () => ({}), sourceDir: "/x" });
    expect(sink.remove).toBeUndefined();
  });
});

describe("OPS2b A2 runOffsiteRetention", () => {
  /** Et lokalt mål med ett ferskt sett (nyeste) og fjerndata med gamle sett. */
  function world({ mode = "apply", remoteDays = [40, 30, 20, 10, 9, 8, 1] } = {}) {
    const out = tempDir("ops2b-rt-out-");
    const state = tempDir("ops2b-rt-state-");
    const newest = makeSet(out, at(1));
    const sink = memorySink({ remote: [...remoteDays.map((d) => nameAt(days(d))), newest.name] });
    const status = emptyStatus();
    status.created_at = at(days(30)).toISOString();
    status.last_tick_at = at(0.25).toISOString();
    const removedSeen = [];
    const prepared = [];
    const w = {
      out, state, sink, status, newest, removedSeen, prepared, catalogFile: join(state, CATALOG_FILE),
      sets: () => listCompleteSets(out, { nowMs: T0.getTime() }),
      run: (over = {}) => runOffsiteRetention({
        retention: { retainDays: 7, keepNewest: 2, mode }, sink, status, statusUsable: true, localSets: w.sets(), catalogFile: w.catalogFile, outDir: out,
        intervalMs: D, now: () => new Date(T0), onRemoved: (name) => removedSeen.push(name),
        prepare: async (dir) => { prepared.push(dir); return prepareSetForOffsite(dir, { recipient: RECIPIENT, encryptManifest: fakeEncryptManifest }); },
        ...over
      })
    };
    return w;
  }

  it("plan sletter ALDRI: utvalget vises (høyst 3, eldste først), ingen verifisering og ingen remove", async () => {
    const w = world({ mode: "plan" });
    const r = await w.run();
    expect(r).toEqual({ state: "planned", code: null, candidates: 6, selected: names(40, 30, 20), removed: [] });
    expect(w.sink.state.removes).toEqual([]);
    expect(w.sink.state.verifies).toEqual([]);
  });

  it("apply: nyeste fjernsett verifiseres FØR noe slettes; så de 3 eldste, og onRemoved kalles for hver", async () => {
    const w = world();
    const r = await w.run();
    expect(r).toEqual({ state: "ok", code: null, candidates: 6, selected: names(40, 30, 20), removed: names(40, 30, 20) });
    expect(w.sink.state.verifies).toEqual([w.newest.name]);
    expect(w.sink.state.removes).toEqual(names(40, 30, 20));
    expect(w.removedSeen).toEqual(names(40, 30, 20));
    expect(w.prepared).toHaveLength(1);
  });

  it("apply uten kandidater verifiserer ingenting og sier ok", async () => {
    const w = world({ remoteDays: [1] });
    await expect(w.run()).resolves.toMatchObject({ state: "ok", candidates: 0, removed: [] });
    expect(w.sink.state.verifies).toEqual([]);
  });

  it("PAUSER (ingen nettverkskall i det hele tatt): status ubrukelig, tidsgap, kjede stille, off-site/verify feiler, status nullstilt uten bevis, tidshold", async () => {
    const cases = [
      ["status_unusable", (w) => w.run({ statusUsable: false })],
      ["time_gap_hold", (w) => { w.status.last_tick_at = at(days(3)).toISOString(); return w.run(); }],
      ["pipeline_stale", (w) => w.run({ localSets: [] })],
      ["pipeline_stale", (w) => { const later = new Date(T0.getTime() + 3 * D); w.status.last_tick_at = new Date(later.getTime() - 15 * 60_000).toISOString(); return w.run({ now: () => later }); }],
      ["offsite_failing", (w) => { w.status.offsite.state = "failed"; return w.run(); }],
      ["verify_failing", (w) => { w.status.restore_verify.state = "failed"; return w.run(); }],
      ["status_unusable", (w) => { w.status.retention.status_reset_at = at(1).toISOString(); return w.run(); }],
      ["time_gap_hold", (w) => { w.status.retention.hold_until = new Date(T0.getTime() + H).toISOString(); return w.run(); }]
    ];
    for (const [code, go] of cases) {
      const w = world();
      await expect(go(w), code).resolves.toEqual({ state: "paused", code, candidates: 0, selected: [], removed: [] });
      expect([w.sink.state.lists, w.sink.state.removes], code).toEqual([0, []]);
    }
  });

  it("status nullstilt MEN med registrert off-site-bevis: pausen slippes (samme regel som lokal retensjon)", async () => {
    const w = world();
    w.status.retention.status_reset_at = at(1).toISOString();
    w.status.offsite.last_set = w.newest.name;
    await expect(w.run()).resolves.toMatchObject({ state: "ok", removed: names(40, 30, 20) });
  });

  it("uten nettverk (tikk uten vellykket off-site-steg): null hvis ingen pause, pausen ellers - aldri listing", async () => {
    const w = world();
    await expect(w.run({ network: false })).resolves.toBeNull();
    w.status.offsite.state = "failed";
    await expect(w.run({ network: false })).resolves.toMatchObject({ state: "paused", code: "offsite_failing" });
    expect(w.sink.state.lists).toBe(0);
  });

  it("listing feiler, nyeste fjernsett er ikke nyeste lokale, eller verifiseringen feiler: ingen remove", async () => {
    const listFails = world();
    listFails.sink.state.failList = true;
    await expect(listFails.run()).resolves.toMatchObject({ state: "failed", code: "offsite_retention_list_failed", removed: [] });

    const stale = world();
    stale.sink.state.remote.delete(stale.newest.name);
    await expect(stale.run()).resolves.toMatchObject({ state: "paused", code: "newest_remote_unverifiable", candidates: 5 });

    const planted = world();
    planted.sink.state.remote.add(nameAt(-0.01)); // et navn «nyere» enn det nyeste lokale settet, men innenfor klokkeslakken: ikke vårt
    await expect(planted.run()).resolves.toMatchObject({ state: "paused", code: "newest_remote_unverifiable" });

    const verifyFails = world();
    verifyFails.sink.state.failVerify = true;
    await expect(verifyFails.run()).resolves.toMatchObject({ state: "failed", code: "offsite_retention_verify_failed", removed: [] });

    for (const w of [listFails, stale, planted, verifyFails]) expect(w.sink.state.removes).toEqual([]);
  });

  it("remove feiler på nr. 2: failed, bare nr. 1 er fjernet og resten røres ikke", async () => {
    const w = world();
    w.sink.state.failRemove = nameAt(days(30));
    await expect(w.run()).resolves.toEqual({ state: "failed", code: "offsite_retention_remove_failed", candidates: 6, selected: names(40, 30, 20), removed: names(40) });
    expect(w.sink.state.removes).toEqual(names(40));
    expect(w.sink.state.remote.has(nameAt(days(20)))).toBe(true);
    expect(w.removedSeen).toEqual(names(40));
  });

  it("adapter uten `remove`: plan virker, apply sier unsupported uten å røre noe", async () => {
    const plan = world({ mode: "plan" });
    delete plan.sink.remove;
    await expect(plan.run()).resolves.toMatchObject({ state: "planned" });
    const apply = world();
    delete apply.sink.remove;
    await expect(apply.run()).resolves.toMatchObject({ state: "unsupported", code: "offsite_retention_unsupported_adapter", removed: [] });
    expect(apply.sink.state.verifies).toEqual([]);
  });

  it("verner siste off-site-bekreftede og siste verifiserte sett, uansett alder", async () => {
    const w = world();
    w.status.offsite.last_set = nameAt(days(40));
    w.status.restore_verify.last_success_set = nameAt(days(30));
    await expect(w.run()).resolves.toMatchObject({ removed: names(20, 10, 9) });
  });

  it("katalogens siste kjente gode sett (lokalt og off-site) slettes aldri; ødelagt eller manglende katalog med hode pauser", async () => {
    const w = world();
    const old = makeSet(w.out, at(days(30)));
    let head = null;
    const rec = openCatalogRecorder({ file: w.catalogFile, now: () => new Date(T0), onHead: (h) => { head = h; } });
    for (const s of w.sets()) rec.ensureSet(s);
    rec.verification(old.name, { ok: true, source: "local" }, at(days(29)).toISOString());
    w.status.catalog_head = head;
    await expect(w.run()).resolves.toMatchObject({ removed: names(40, 20, 10) });

    w.status.catalog_head = { seq: head.seq + 1, hash: "0".repeat(64) };
    await expect(w.run()).resolves.toMatchObject({ state: "paused", code: "catalog_broken", removed: [] });
    writeFileSync(w.catalogFile, "not json\n");
    w.status.catalog_head = head;
    await expect(w.run()).resolves.toMatchObject({ state: "paused", code: "catalog_broken" });
    const gone = world();
    gone.status.catalog_head = head;
    await expect(gone.run()).resolves.toMatchObject({ state: "paused", code: "catalog_broken" });
    expect(gone.sink.state.removes).toEqual([]);
  });

  it("vaktbikkja har gitt opp midt i: ingen flere slettinger", async () => {
    const w = world();
    let given = false;
    await expect(w.run({ abandoned: () => given, onRemoved: () => { given = true; } })).resolves.toMatchObject({ removed: names(40) });
    expect(w.sink.state.removes).toEqual(names(40));
  });
});

/** Ekte tikk (temp-filsystem, falsk klokke) med en off-site-adapter i minnet. Statusen er fra et system som har kjørt før. */
function harness({ env = {}, sink = memorySink(), flags = {}, ran = true, mutate = () => undefined } = {}) {
  const out = tempDir("ops2b-or-out-");
  let current = new Date(T0);
  const now = () => new Date(current);
  const exportDir = tempDir("ops2b-or-export-");
  const baseEnv = { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT, JARVIS_DB_ADMIN_PASSWORD: "test-admin-pw-12345", JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis", ...env };
  const config = loadScheduleConfig({ out, mode: "direct", "status-export-dir": exportDir, ...flags }, baseEnv);
  if (ran) {
    const st = emptyStatus();
    st.created_at = at(days(30)).toISOString();
    st.last_tick_at = at(0.25).toISOString();
    mutate(st);
    mkdirSync(dirname(config.statusFile), { recursive: true });
    writeFileSync(config.statusFile, JSON.stringify(st));
  }
  const logs = [];
  const h = {
    out, config, logs, sink, env: baseEnv, backupError: null, now,
    advance: (ms) => { current = new Date(current.getTime() + ms); },
    status: () => readStatusFile(config.statusFile).status,
    statusBytes: () => readFileSync(config.statusFile, "utf8"),
    exportBytes: () => readFileSync(join(exportDir, "backup-status.json"), "utf8"),
    exported: () => JSON.parse(h.exportBytes()),
    deps: () => buildDefaultDeps(config, baseEnv, {
      now,
      log: (level, event, fields) => logs.push({ level, event, ...fields }),
      sink: h.sink,
      backup: async () => ({ name: makeSet(out, now()).name }),
      heartbeat: {
        configured: false,
        start: async () => ({ ok: true }), success: async () => ({ ok: true }), fail: async () => ({ ok: true }),
        last: () => ({ last_ping_at: null, last_ping_kind: null, last_ping_ok: null, last_error_code: null })
      },
      prepareSet: (dir, opts) => prepareSetForOffsite(dir, { ...opts, encryptManifest: fakeEncryptManifest })
    }),
    tick: (cfg = config) => runTick(cfg, h.deps(), baseEnv)
  };
  return h;
}

const REMOTE_DAYS = [40, 30, 20, 10, 9, 8, 1];
const APPLY = { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "7", JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "2", JARVIS_BACKUP_OFFSITE_PRUNE: "apply" };
const PLAN = { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "7", JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "2" };
const remoteOld = () => memorySink({ remote: REMOTE_DAYS.map((d) => nameAt(days(d))) });

describe("OPS2b A2 i tikket", () => {
  it("uten JARVIS_BACKUP_OFFSITE_RETAIN_DAYS kalles `remove` ALDRI, og status og eksport er byte-like med et oppsett der de andre flaggene er satt", async () => {
    const plain = harness({ sink: remoteOld() });
    const others = harness({ sink: remoteOld(), env: { JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "2", JARVIS_BACKUP_OFFSITE_PRUNE: "apply" } });
    for (const h of [plain, others]) expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK, actions: ["backup", "offsite"] });
    expect(plain.sink.state.removes).toEqual([]);
    expect(others.sink.state.removes).toEqual([]);
    expect(plain.statusBytes()).toBe(others.statusBytes());
    expect(plain.exportBytes()).toBe(others.exportBytes());
    expect(plain.status()).not.toHaveProperty("offsite_retention");
    expect(plain.exported()).not.toHaveProperty("offsite_retention");
  });

  it("plan (standard): seksjonen viser hva som ville blitt slettet, ingenting fjernes, eksporten bærer seksjonen", async () => {
    const h = harness({ env: PLAN, sink: remoteOld() });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, offsite_retention: { state: "planned", code: null, candidates: 6, removed: 0 } });
    expect(h.status().offsite_retention).toEqual({ state: "planned", code: null, mode: "plan", last_run_at: T0.toISOString(), candidates: 6, removed: 0, last_pruned_at: null });
    expect(h.exported().offsite_retention).toEqual(h.status().offsite_retention);
    expect(h.sink.state.removes).toEqual([]);
    expect(h.sink.state.remote.size).toBe(REMOTE_DAYS.length + 1);
  });

  it("apply: de 3 eldste fjernes; et tikk uten forfall rører ingenting (ingen listing); neste døgn tas de neste og last_pruned_at oppdateres", async () => {
    const h = harness({ env: APPLY, sink: remoteOld() });
    await h.tick();
    expect(h.sink.state.removes).toEqual(names(40, 30, 20));
    const first = h.status().offsite_retention;
    expect(first).toEqual({ state: "ok", code: null, mode: "apply", last_run_at: T0.toISOString(), candidates: 6, removed: 3, last_pruned_at: T0.toISOString() });
    const lists = h.sink.state.lists;

    h.advance(15 * 60_000);
    expect(await h.tick()).toMatchObject({ outcome: "nothing_due" });
    expect(h.sink.state.lists).toBe(lists);
    expect(h.status().offsite_retention).toEqual(first);

    h.advance(D);
    await h.tick();
    expect(h.sink.state.removes).toEqual(names(40, 30, 20, 10, 9, 8));
    expect(h.status().offsite_retention).toMatchObject({ state: "ok", removed: 3, last_pruned_at: new Date(T0.getTime() + D + 15 * 60_000).toISOString() });
  });

  it("etterfyllingsvernet: med apply sendes gamle lokale sett ikke tilbake; med plan er etterfyllingen uendret", async () => {
    const seed = (h) => { for (const d of [40, 30, 20]) makeSet(h.out, at(days(d))); };
    const apply = harness({ env: APPLY });
    seed(apply);
    await apply.tick();
    expect(apply.sink.state.pushes).toEqual([nameAt(0), nameAt(days(20))]); // 20 d er blant de 2 nyeste lokale
    const plan = harness({ env: PLAN });
    seed(plan);
    await plan.tick();
    expect(plan.sink.state.pushes).toEqual([nameAt(0), nameAt(days(20)), nameAt(days(30))]);
  });

  it("off-site-steget feiler: paused offsite_failing, ingen remove", async () => {
    const sink = remoteOld();
    sink.state.failPush = new OffsiteError("offsite_failed", "nede");
    const h = harness({ env: APPLY, sink });
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.OFFSITE_FAILED });
    expect(sink.state.removes).toEqual([]);
    expect(h.status().offsite_retention).toMatchObject({ state: "paused", code: "offsite_failing", removed: 0 });
  });

  it("ugyldig konfig: failed med lukket kode, backupen går, ingenting slettes og exit-koden endres ikke", async () => {
    const h = harness({ env: { ...APPLY, JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "evig" }, sink: remoteOld() });
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK });
    expect(h.status().offsite_retention).toMatchObject({ state: "failed", code: "offsite_retention_config_invalid", mode: null, removed: 0 });
    expect(h.sink.state.removes).toEqual([]);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "offsite_retention_config_invalid" }));
  });

  it("status oppdaget nullstilt i DETTE tikket: dagens kopi er ikke nok bevis til å slette - neste tikk kan", async () => {
    const h = harness({ env: APPLY, sink: remoteOld(), ran: false });
    await h.tick();
    expect(h.sink.state.removes).toEqual([]);
    expect(h.status().offsite_retention).toMatchObject({ state: "paused", code: "status_unusable" });
    h.advance(D);
    await h.tick();
    expect(h.sink.state.removes).toEqual(names(40, 30, 20));
  });

  it("vaktbikkja: en remove som henger gir offsite_retention_timeout, exit 5 og sluppet lås; det hengte tikket skriver ingenting senere", async () => {
    const sink = remoteOld();
    sink.state.hangRemove = true;
    const h = harness({ env: APPLY, sink });
    const r = await h.tick({ ...h.config, tickBudgetMs: 1500 });
    expect(r).toMatchObject({ exitCode: EXIT.OFFSITE_FAILED, outcome: "failed", failed: ["offsite"] });
    expect(h.status().offsite_retention).toMatchObject({ state: "failed", code: "offsite_retention_timeout", mode: "apply" });
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "tick_watchdog_fired", stage: "offsite_retention" }));
    expect(existsSync(h.config.lockFile)).toBe(false);
    const before = h.statusBytes();
    sink.state.hangRemove = false;
    sink.state.release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.statusBytes()).toBe(before);
    expect(sink.state.removes).toEqual(names(40));
  });

  it("med katalog-flagget på føres pruned_offsite i katalogen for hvert fjernet sett", async () => {
    const h = harness({ env: { ...APPLY, JARVIS_BACKUP_CATALOG: "on" }, sink: remoteOld() });
    await h.tick();
    const pruned = readCatalog(join(h.config.stateDir, CATALOG_FILE)).entries.filter((e) => e.kind === "pruned_offsite");
    expect(pruned.map((e) => [e.set, e.detail])).toEqual(names(40, 30, 20).map((n) => [n, { adapter: "local" }]));
  });
});

describe("OPS2b A2 lifecycle.mjs offsite-retention", () => {
  function cli({ ran = true } = {}) {
    const out = tempDir("ops2b-or-cli-out-");
    const state = tempDir("ops2b-or-cli-state-");
    const statusFile = join(state, "backup-status.json");
    const newest = makeSet(out, at(1));
    if (ran) {
      const st = emptyStatus();
      st.created_at = at(days(30)).toISOString();
      st.last_tick_at = at(0.25).toISOString();
      writeFileSync(statusFile, JSON.stringify(st));
    }
    const sink = memorySink({ remote: [...REMOTE_DAYS.map((d) => nameAt(days(d))), newest.name] });
    const env = { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT, JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis", ...PLAN };
    const run = async (sub, extra = {}, injectSink = sink) => {
      const printed = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line) => printed.push(line));
      const code = await main(["offsite-retention", sub, "--out", out, "--state-dir", state], { ...env, ...extra }, {
        now: () => new Date(T0), log: () => undefined, sink: injectSink, prepareSet: (dir, opts) => prepareSetForOffsite(dir, { ...opts, encryptManifest: fakeEncryptManifest })
      });
      spy.mockRestore();
      return { code, json: JSON.parse(printed.join("\n")) };
    };
    return { out, state, statusFile, sink, newest, run };
  }

  it("uten antall dager (eller med ugyldig verdi): exit 1, ingenting slettes og statusen er urørt", async () => {
    const c = cli();
    const before = readFileSync(c.statusFile, "utf8");
    const off = await c.run("apply", { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "" });
    expect([off.code, off.json.reason]).toEqual([CLI_EXIT.USAGE, "not_configured"]);
    const bad = await c.run("apply", { JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "-1" });
    expect([bad.code, bad.json.reason]).toEqual([CLI_EXIT.USAGE, "offsite_retention_config_invalid"]);
    expect(c.sink.state.removes).toEqual([]);
    expect(readFileSync(c.statusFile, "utf8")).toBe(before);
  });

  it("plan: exit 0 med utvalget, sletter aldri (selv om miljøet sier apply) og skriver ikke statusen", async () => {
    const c = cli();
    const before = readFileSync(c.statusFile, "utf8");
    const r = await c.run("plan", { JARVIS_BACKUP_OFFSITE_PRUNE: "apply" });
    expect(r.code).toBe(CLI_EXIT.OK);
    expect(r.json).toMatchObject({ command: "offsite-retention plan", mode: "plan", state: "planned", candidates: 6, selected: names(40, 30, 20), removed: [], retain_days: 7, keep_newest: 2 });
    expect(c.sink.state.removes).toEqual([]);
    expect(readFileSync(c.statusFile, "utf8")).toBe(before);
  });

  it("apply: sletter de 3 eldste (også uten PRUNE=apply i miljøet - kommandoen ER valget) og skriver seksjonen; resten av statusen beholdes", async () => {
    const c = cli();
    const before = JSON.parse(readFileSync(c.statusFile, "utf8"));
    const r = await c.run("apply");
    expect([r.code, r.json.state, r.json.removed]).toEqual([CLI_EXIT.OK, "ok", names(40, 30, 20)]);
    const after = JSON.parse(readFileSync(c.statusFile, "utf8"));
    expect(after.offsite_retention).toMatchObject({ state: "ok", mode: "apply", removed: 3, candidates: 6 });
    expect({ ...after, offsite_retention: undefined }).toEqual({ ...before, offsite_retention: undefined });
  });

  it("en FEILET verifiseringsrapport fra PC-en (kopiert til state-mappen) pauser slettingen også her: paused verify_failing, ingen remove", async () => {
    const c = cli();
    writeFileSync(join(c.state, "restore-verify-report.json"), JSON.stringify({ schema: 1, finished_at: at(0.1).toISOString(), ok: false, set: c.newest.name, duration_s: 1, source: "offsite", error_code: "verify_failed" }));
    const r = await c.run("apply");
    expect([r.code, r.json.state, r.json.reason]).toEqual([CLI_EXIT.UNKNOWN, "paused", "verify_failing"]);
    expect(c.sink.state.removes).toEqual([]);
  });

  it("uten en lesbar statusfil: paused (exit 4), ingen remove og ingen statusfil opprettes; opptatt lås = exit 3", async () => {
    const none = cli({ ran: false });
    const r = await none.run("apply");
    expect([r.code, r.json.state, r.json.reason]).toEqual([CLI_EXIT.UNKNOWN, "paused", "status_unusable"]);
    expect(existsSync(none.statusFile)).toBe(false);
    expect(none.sink.state.removes).toEqual([]);

    const busy = cli();
    const lock = acquireLock(join(busy.state, ".backup-schedule.lock"), { now: () => new Date(T0), staleMs: 3_600_000 });
    const held = await busy.run("apply");
    lock.release();
    expect([held.code, held.json.reason]).toEqual([CLI_EXIT.BUSY, "busy"]);
    expect(busy.sink.state.removes).toEqual([]);
  });

  it("rsync_ssh (ingen remove): apply sier unsupported, exit 1", async () => {
    const c = cli();
    const ssh = memorySink({ remote: [...c.sink.state.remote] });
    delete ssh.remove;
    const r = await c.run("apply", {}, ssh);
    expect([r.code, r.json.state, r.json.reason]).toEqual([CLI_EXIT.USAGE, "unsupported", "offsite_retention_unsupported_adapter"]);
  });
});
