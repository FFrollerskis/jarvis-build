import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_FILE, INVENTORY_FILE, localFacts, openCatalogRecorder, readCatalog, restorePoints } from "../lib/catalog.mjs";
import { loadScheduleConfig } from "../lib/config.mjs";
import { ConfigError } from "../lib/env.mjs";
import { acquireLock } from "../lib/lock.mjs";
import { offsiteBackfillFilter, offsiteRetentionSection, offsiteSetsToPrune, parseOffsiteRetention, runOffsiteRetention } from "../lib/offsite-retention.mjs";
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

/** En off-site-adapter i minnet med `remove` (alle kall registreres; ingenting slettes utenfor `state.remote`). `partial` = navn som bare er DELVIS lastet opp (verify avviser, push reparerer). */
function memorySink({ remote = [], partial = [] } = {}) {
  const state = { remote: new Set(remote), partial: new Set(partial), verification: "sha256", sizeOnly: new Set(), unreachable: new Set(), lists: 0, removes: [], verifies: [], verified: [], pushes: [], failPush: null, failList: false, failVerify: false, failRemove: null, hangRemove: false, release: null };
  const answer = (prepared) => ({ verification: state.sizeOnly.has(prepared.name) ? "size_only" : state.verification, files: prepared.files.length, bytes: prepared.bytes });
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
      state.partial.delete(prepared.name);
      return answer(prepared);
    },
    verify: async (prepared) => {
      state.verifies.push(prepared.name);
      state.verified.push(prepared);
      if (state.failVerify || state.unreachable.has(prepared.name)) throw new OffsiteError("offsite_failed", "avvik");
      if (state.partial.has(prepared.name) || !state.remote.has(prepared.name)) throw new OffsiteError("offsite_verify_failed", "off-site-kopien avviker");
      return answer(prepared);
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

  it("systemd-eksempelet gir tikket mer tid enn det største standardtaket (alle steg og retensjon), ellers drepes et lovlig tikk", () => {
    const unit = readFileSync(new URL("../../../infra/backup/jarvis-backup.service", import.meta.url), "utf8");
    const hours = Number(/^TimeoutStartSec=(\d+)h$/m.exec(unit)?.[1]);
    const config = loadScheduleConfig({ out: tempDir("ops2b-unit-") }, { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis", JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "30" });
    expect(config.tickBudgetMs).toBe(735 * 60_000);
    expect(hours * H).toBeGreaterThan(config.tickBudgetMs);
  });
});

describe("OPS2b A2 utvalget (ren funksjon)", () => {
  const select = (list, more = {}) => offsiteSetsToPrune({ names: list, confirmed: new Set(list), retainDays: 7, keepNewest: 2, nowMs: T0.getTime(), maxPerRun: 100, ...more });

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
    expect(offsiteSetsToPrune({ names: many, confirmed: new Set(many), retainDays: 7, keepNewest: 2, nowMs: T0.getTime() })).toEqual(names(60, 50, 40));
  });

  it("statusseksjonen: last_pruned_at beholdes til neste FAKTISKE sletting", () => {
    const earlier = { last_pruned_at: at(days(3)).toISOString() };
    const none = { state: "ok", code: null, candidates: 0, removed: [] };
    expect(offsiteRetentionSection(earlier, none, { mode: "apply", at: T0.toISOString() }).last_pruned_at).toBe(earlier.last_pruned_at);
    expect(offsiteRetentionSection(earlier, { ...none, removed: [nameAt(1)] }, { mode: "apply", at: T0.toISOString() }).last_pruned_at).toBe(T0.toISOString());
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

  it("lokal sti: listen viser bare ekte kataloger - en symlenke til en katalog med settnavn er ikke et sett", async () => {
    const { root, target, sink } = localSetup();
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const foreign = makeSet(elsewhere, at(48));
    symlinkSync(foreign.dir, join(target, foreign.name));
    const real = makeSet(target, at(24));
    await expect(sink.list()).resolves.toEqual([real.name]);
  });

  it("lokal sti: et mål som via symlenke LØSER inn i backup- eller state-mappen nektes (retensjonen kunne ellers slettet lokale sett); en lenke til et annet sted går", async () => {
    const { root, source } = localSetup();
    const state = join(root, "state");
    const elsewhere = join(root, "disk");
    for (const dir of [state, elsewhere, join(source, "mirror"), join(state, "mirror")]) mkdirSync(dir);
    for (const dir of [source, join(source, "mirror"), join(state, "mirror"), elsewhere]) writeFileSync(join(dir, LOCAL_MARKER), "");
    const kept = makeSet(source, at(48));
    const linkTo = (name, dir) => {
      const link = join(root, name);
      symlinkSync(dir, link);
      return createOffsiteSink({ adapter: "local", dir: link, allowSameDevice: true, timeoutMs: 30_000 }, { sourceDir: source, stateDir: state });
    };
    for (const [name, dir] of [["to-backup", source], ["into-backup", join(source, "mirror")], ["into-state", join(state, "mirror")]]) {
      const sink = linkTo(name, dir);
      await expect(sink.list(), name).rejects.toMatchObject({ code: "offsite_config_invalid" });
      await expect(sink.remove(kept.name), name).rejects.toBeInstanceOf(OffsiteError);
    }
    expect(existsSync(kept.dir)).toBe(true);
    await expect(linkTo("to-disk", elsewhere).list()).resolves.toEqual([]);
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
  /** Et lokalt mål med et ferskt sett (nyeste) og et ett døgn gammelt (to bekreftbare), og fjerndata med gamle sett. */
  function world({ mode = "apply", remoteDays = [40, 30, 20, 10, 9, 8, 1] } = {}) {
    const out = tempDir("ops2b-rt-out-");
    const state = tempDir("ops2b-rt-state-");
    if (remoteDays.includes(1)) makeSet(out, at(days(1)));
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

  it("plan sletter ALDRI: HELE kandidatlisten vises (eldste først), etter samme bekreftelse som apply, og ingen remove", async () => {
    const w = world({ mode: "plan" });
    const r = await w.run();
    expect(r).toEqual({ state: "planned", code: null, candidates: 6, selected: names(40, 30, 20, 10, 9, 8), removed: [] });
    expect(w.sink.state.removes).toEqual([]);
    expect(w.sink.state.verifies).toEqual([w.newest.name, nameAt(days(1))]);
  });

  it("apply: de KEEP_NEWEST nyeste verifiseres (nyeste først) FØR noe slettes; så de 3 eldste, og onRemoved kalles for hver", async () => {
    const w = world();
    const r = await w.run();
    expect(r).toEqual({ state: "ok", code: null, candidates: 6, selected: names(40, 30, 20), removed: names(40, 30, 20) });
    expect(w.sink.state.verifies).toEqual([w.newest.name, nameAt(days(1))]);
    expect(w.sink.state.removes).toEqual(names(40, 30, 20));
    expect(w.removedSeen).toEqual(names(40, 30, 20));
    expect(w.prepared).toHaveLength(2);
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

/** Ekte tikk (temp-filsystem, falsk klokke) med en off-site-adapter i minnet. Statusen er fra et system som har kjørt før. `local` = alder i døgn for lokale sett som finnes fra før. */
function harness({ env = {}, sink = memorySink(), flags = {}, ran = true, local = [], mutate = () => undefined } = {}) {
  const out = tempDir("ops2b-or-out-");
  for (const d of local) makeSet(out, at(days(d)));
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
    const h = harness({ env: PLAN, sink: remoteOld(), local: [1] });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, offsite_retention: { state: "planned", code: null, candidates: 6, removed: 0 } });
    expect(h.status().offsite_retention).toEqual({ state: "planned", code: null, mode: "plan", last_run_at: T0.toISOString(), candidates: 6, removed: 0, last_pruned_at: null });
    expect(h.exported().offsite_retention).toEqual(h.status().offsite_retention);
    expect(h.sink.state.removes).toEqual([]);
    expect(h.sink.state.remote.size).toBe(REMOTE_DAYS.length + 1);
  });

  it("apply: de 3 eldste fjernes; et tikk uten forfall rører ingenting (ingen listing); neste døgn tas de neste og last_pruned_at oppdateres", async () => {
    const h = harness({ env: APPLY, sink: remoteOld(), local: [1] });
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
    expect(h.exported().offsite_retention).toEqual(h.status().offsite_retention); // konfigfeilen skal SES utenfra
    expect(h.sink.state.removes).toEqual([]);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "offsite_retention_config_invalid" }));
  });

  it("etter tilbakerulling (antall dager fjernet) eksporteres den gamle seksjonen ikke lenger", async () => {
    const old = { state: "ok", code: null, mode: "apply", last_run_at: at(days(1)).toISOString(), candidates: 0, removed: 0, last_pruned_at: null };
    const h = harness({ sink: remoteOld(), mutate: (st) => { st.offsite_retention = old; } });
    await h.tick();
    expect(h.status().offsite_retention).toEqual(old);
    expect(h.exported()).not.toHaveProperty("offsite_retention");
  });

  it("vaktbikkja: et hengt tikk som våkner senere fører ingenting i katalogen", async () => {
    let release;
    const sink = remoteOld();
    const push = sink.push;
    sink.push = async (prepared) => {
      await new Promise((resolve) => { release = resolve; });
      return push(prepared);
    };
    const h = harness({ env: { ...APPLY, JARVIS_BACKUP_CATALOG: "on" }, sink, local: [1] });
    expect(await h.tick({ ...h.config, tickBudgetMs: 1500 })).toMatchObject({ outcome: "failed", failed: ["offsite"] });
    const file = join(h.config.stateDir, CATALOG_FILE);
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sink.state.pushes).toHaveLength(1); // det hengte steget fullførte virkelig
    expect(existsSync(file) ? readFileSync(file, "utf8") : "").toBe(before);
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
    const h = harness({ env: APPLY, sink, local: [1] });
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
    const h = harness({ env: { ...APPLY, JARVIS_BACKUP_CATALOG: "on" }, sink: remoteOld(), local: [1] });
    await h.tick();
    const pruned = readCatalog(join(h.config.stateDir, CATALOG_FILE)).entries.filter((e) => e.kind === "pruned_offsite");
    expect(pruned.map((e) => [e.set, e.detail])).toEqual(names(40, 30, 20).map((n) => [n, { adapter: "local" }]));
    const seen = JSON.parse(readFileSync(join(h.config.stateDir, INVENTORY_FILE), "utf8")).names;
    expect(seen).toContain(nameAt(days(10)));
    expect(seen.filter((n) => names(40, 30, 20).includes(n))).toEqual([]); // slettet = ikke lenger «sett»
  });
});

describe("OPS2b A2 lifecycle.mjs offsite-retention", () => {
  function cli({ ran = true, localHours = [days(1), 1], lastTickHours = 0.25 } = {}) {
    const out = tempDir("ops2b-or-cli-out-");
    const state = tempDir("ops2b-or-cli-state-");
    const statusFile = join(state, "backup-status.json");
    const newest = localHours.map((h) => makeSet(out, at(h))).at(-1);
    if (ran) {
      const st = emptyStatus();
      st.created_at = at(days(30)).toISOString();
      st.last_tick_at = at(lastTickHours).toISOString();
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

  const PRUNE_APPLY = { JARVIS_BACKUP_OFFSITE_PRUNE: "apply" };

  it("plan: exit 0 med HELE utvalget, sletter aldri (selv om miljøet sier apply) og skriver ikke statusen", async () => {
    const c = cli();
    const before = readFileSync(c.statusFile, "utf8");
    const r = await c.run("plan", PRUNE_APPLY);
    expect(r.code).toBe(CLI_EXIT.OK);
    expect(r.json).toMatchObject({ command: "offsite-retention plan", mode: "plan", state: "planned", candidates: 6, selected: names(40, 30, 20, 10, 9, 8), removed: [], retain_days: 7, keep_newest: 2 });
    expect(c.sink.state.removes).toEqual([]);
    expect(readFileSync(c.statusFile, "utf8")).toBe(before);
  });

  it("apply mens .env står på plan (eller usatt): nektet (exit 1) - neste tikk ville ellers sendt de slettede settene tilbake", async () => {
    const c = cli();
    const before = readFileSync(c.statusFile, "utf8");
    const r = await c.run("apply");
    expect([r.code, r.json.reason]).toEqual([CLI_EXIT.USAGE, "prune_mode_plan"]);
    expect(c.sink.state.removes).toEqual([]);
    expect(c.sink.state.lists).toBe(0);
    expect(readFileSync(c.statusFile, "utf8")).toBe(before);
  });

  it("apply (med PRUNE=apply): sletter de 3 eldste og skriver seksjonen; resten av statusen beholdes", async () => {
    const c = cli();
    const before = JSON.parse(readFileSync(c.statusFile, "utf8"));
    const r = await c.run("apply", PRUNE_APPLY);
    expect([r.code, r.json.state, r.json.removed]).toEqual([CLI_EXIT.OK, "ok", names(40, 30, 20)]);
    const after = JSON.parse(readFileSync(c.statusFile, "utf8"));
    expect(after.offsite_retention).toMatchObject({ state: "ok", mode: "apply", removed: 3, candidates: 6 });
    expect({ ...after, offsite_retention: undefined }).toEqual({ ...before, offsite_retention: undefined });
  });

  it("en FEILET verifiseringsrapport fra PC-en (kopiert til state-mappen) pauser slettingen også her: paused verify_failing, ingen remove", async () => {
    const c = cli();
    writeFileSync(join(c.state, "restore-verify-report.json"), JSON.stringify({ schema: 1, finished_at: at(0.1).toISOString(), ok: false, set: c.newest.name, duration_s: 1, source: "offsite", error_code: "verify_failed" }));
    const r = await c.run("apply", PRUNE_APPLY);
    expect([r.code, r.json.state, r.json.reason]).toEqual([CLI_EXIT.UNKNOWN, "paused", "verify_failing"]);
    expect(c.sink.state.removes).toEqual([]);
  });

  it("uten en lesbar statusfil: paused (exit 4), ingen remove og ingen statusfil opprettes; opptatt lås = exit 3", async () => {
    const none = cli({ ran: false });
    const r = await none.run("apply", PRUNE_APPLY);
    expect([r.code, r.json.state, r.json.reason]).toEqual([CLI_EXIT.UNKNOWN, "paused", "status_unusable"]);
    expect(existsSync(none.statusFile)).toBe(false);
    expect(none.sink.state.removes).toEqual([]);

    const busy = cli();
    const lock = acquireLock(join(busy.state, ".backup-schedule.lock"), { now: () => new Date(T0), staleMs: 3_600_000 });
    const held = await busy.run("apply", PRUNE_APPLY);
    lock.release();
    expect([held.code, held.json.reason]).toEqual([CLI_EXIT.BUSY, "busy"]);
    expect(busy.sink.state.removes).toEqual([]);
  });

  it("tidsreglene gjelder gjennom kommandoen, med intervallet fra konfig: langt gap siden forrige tikk og stille kjede gir pause, ingen remove", async () => {
    for (const [options, reason] of [[{ lastTickHours: 72 }, "time_gap_hold"], [{ localHours: [96, 72] }, "pipeline_stale"]]) {
      const c = cli(options);
      const r = await c.run("apply", PRUNE_APPLY);
      expect([r.code, r.json.state, r.json.reason], reason).toEqual([CLI_EXIT.UNKNOWN, "paused", reason]);
      expect(c.sink.state.removes, reason).toEqual([]);
    }
  });

  it("apply fører slettingen i en katalog som alt finnes, også når flagget er slått av igjen", async () => {
    const c = cli();
    const file = join(c.state, CATALOG_FILE);
    openCatalogRecorder({ file, now: () => new Date(T0) }).ensureSet(listCompleteSets(c.out, { nowMs: T0.getTime() }).at(-1));
    const r = await c.run("apply", PRUNE_APPLY);
    expect(r.json.removed).toEqual(names(40, 30, 20));
    expect(readCatalog(file).entries.filter((e) => e.kind === "pruned_offsite").map((e) => e.set)).toEqual(names(40, 30, 20));
    const last = readCatalog(file).entries.at(-1);
    expect(readStatusFile(c.statusFile).status.catalog_head).toEqual({ seq: last.seq, hash: last.hash });
  });

  it("rsync_ssh (ingen remove): apply sier unsupported, exit 1", async () => {
    const c = cli();
    const ssh = memorySink({ remote: [...c.sink.state.remote] });
    delete ssh.remove;
    const r = await c.run("apply", PRUNE_APPLY, ssh);
    expect([r.code, r.json.state, r.json.reason]).toEqual([CLI_EXIT.USAGE, "unsupported", "offsite_retention_unsupported_adapter"]);
  });

  // Et feilet verifikat fra PC-en skal nå katalogen FØR noe annet, også når `apply` har skrevet statusen før neste tikk.
  it("apply fletter en FEILET PC-kvittering og fører den i katalogen: settet mister «siste kjente gode», og neste tikk fører den ikke to ganger", async () => {
    const c = cli();
    const catalog = { JARVIS_BACKUP_CATALOG: "on" };
    const st = JSON.parse(readFileSync(c.statusFile, "utf8"));
    Object.assign(st.restore_verify, { state: "ok", last_set: c.newest.name, last_success_set: c.newest.name, last_success_at: at(2).toISOString(), last_attempt_at: at(2).toISOString(), source: "local", reported_by: "local" });
    writeFileSync(c.statusFile, JSON.stringify(st));
    writeFileSync(join(c.state, "restore-verify-report.json"), JSON.stringify({ schema: 1, finished_at: at(0.1).toISOString(), ok: false, set: c.newest.name, duration_s: 1, source: "offsite", error_code: "verify_integrity" }));
    const before = await c.run("apply", { ...PRUNE_APPLY, ...catalog });
    expect([before.json.state, before.json.reason]).toEqual(["paused", "verify_failing"]);
    const file = join(c.state, CATALOG_FILE);
    const failed = () => readCatalog(file).entries.filter((e) => e.kind === "restore_failed");
    expect(failed()).toMatchObject([{ set: c.newest.name, detail: { source: "external", code: "verify_integrity" } }]);
    expect((await c.run("apply", { ...PRUNE_APPLY, ...catalog })).code).toBe(CLI_EXIT.UNKNOWN);
    expect(failed()).toHaveLength(1);
  });

  it("apply: en PC-kvittering om en feil i selve verifiseringen pauser slettingen, men er ingen dom: ingen restore_failed og settet beholder «siste kjente gode»", async () => {
    const c = cli();
    const catalog = { JARVIS_BACKUP_CATALOG: "on" };
    const st = JSON.parse(readFileSync(c.statusFile, "utf8"));
    const file = join(c.state, CATALOG_FILE);
    const sets = () => listCompleteSets(c.out, { nowMs: T0.getTime() });
    const earlier = openCatalogRecorder({ file, now: () => new Date(T0) });
    earlier.ensureSet(sets().at(-1));
    earlier.verification(c.newest.name, { ok: true, source: "local" }, at(2).toISOString());
    Object.assign(st, { catalog_head: { seq: earlier.entries.length, hash: earlier.entries.at(-1).hash } });
    Object.assign(st.restore_verify, { state: "ok", last_set: c.newest.name, last_success_set: c.newest.name, last_success_at: at(2).toISOString(), last_attempt_at: at(2).toISOString(), source: "local", reported_by: "local" });
    writeFileSync(c.statusFile, JSON.stringify(st));
    writeFileSync(join(c.state, "restore-verify-report.json"), JSON.stringify({ schema: 1, finished_at: at(0.1).toISOString(), ok: false, set: c.newest.name, duration_s: 1, source: "offsite", error_code: "verify_failed" }));
    const r = await c.run("apply", { ...PRUNE_APPLY, ...catalog });
    expect([r.json.state, r.json.reason]).toEqual(["paused", "verify_failing"]);
    const entries = readCatalog(file).entries;
    expect(entries.filter((e) => e.kind === "restore_failed")).toEqual([]);
    const points = restorePoints(entries, { local: localFacts(c.out, entries.map((e) => e.set), sets()) });
    expect(points.find((p) => p.last_known_good)?.set).toBe(c.newest.name);
  });

  it("apply med katalogen i bruk husker hva målet viser (uten det slettede); plan skriver ingenting", async () => {
    const c = cli();
    const env = { JARVIS_BACKUP_CATALOG: "on" };
    await c.run("plan", { ...PRUNE_APPLY, ...env });
    const inventory = join(c.state, "offsite-inventory.json");
    expect(existsSync(inventory)).toBe(false);
    await c.run("apply", { ...PRUNE_APPLY, ...env });
    expect(JSON.parse(readFileSync(inventory, "utf8"))).toMatchObject({ schema: 1, listed_at: T0.toISOString(), names: [...c.sink.state.remote].sort() });
    expect(c.sink.state.remote.has(names(40)[0])).toBe(false);
  });
});

// Vernet av «siste kjente gode» bygger ikke bare på det katalogen har ført.
describe("OPS2b fiks: den ført nyeste gode mangler i målet - den nyeste som FINNES der vernes", () => {
  it("et eldre verifisert sett i målet slettes ikke selv om et nyere (borte) er ført som siste gode", async () => {
    const out = tempDir("ops2b-fix-seen-out-");
    const state = tempDir("ops2b-fix-seen-state-");
    makeSet(out, at(days(1)));
    makeSet(out, at(days(8)));
    const catalogFile = join(state, CATALOG_FILE);
    let head = null;
    const rec = openCatalogRecorder({ file: catalogFile, now: () => new Date(T0), onHead: (h) => { head = h; } });
    for (const d of [30, 20]) {
      rec.offsiteConfirmed(nameAt(days(d)), { adapter: "local", verification: "sha256" }, at(days(d) - 1).toISOString());
      rec.verification(nameAt(days(d)), { ok: true, source: "offsite" }, at(days(d) - 2).toISOString());
    }
    const sink = memorySink({ remote: [40, 30, 10, 9, 8, 1].map((d) => nameAt(days(d))) }); // 20-døgnssettet er borte fra målet
    const status = emptyStatus();
    status.created_at = at(days(60)).toISOString();
    status.last_tick_at = at(0.25).toISOString();
    status.catalog_head = head;
    const r = await runOffsiteRetention({
      retention: { retainDays: 7, keepNewest: 2, mode: "apply" }, sink, status, statusUsable: true, localSets: listCompleteSets(out, { nowMs: T0.getTime() }), catalogFile, outDir: out,
      intervalMs: D, now: () => new Date(T0), prepare: (dir) => prepareSetForOffsite(dir, { recipient: RECIPIENT, encryptManifest: fakeEncryptManifest })
    });
    expect(r).toMatchObject({ state: "ok", removed: names(40, 10, 9) });
    expect(sink.state.remote.has(nameAt(days(30)))).toBe(true);
  });
});

// Et NAVN i målet er ikke en komplett kopi. Invarianten: et sett X slettes bare når minst KEEP_NEWEST BEKREFTET komplette sett (SHA-256) er nyere enn X.
describe("OPS2b fiks: bare bekreftet komplette sett teller i «de N nyeste»", () => {
  /** Lokale sett (alder i døgn) + fjernnavn. `run()` er ett `apply`-kjør med dagens klokke; alt som fjernes, måles mot invarianten. */
  function scene({ localDays, remoteDays, partial = [], keepNewest = 2, catalogFile, head = null, localSets }) {
    const out = tempDir("ops2b-fix-out-");
    const state = tempDir("ops2b-fix-state-");
    for (const d of localDays) makeSet(out, at(days(d)));
    const sink = memorySink({ remote: remoteDays.map((d) => nameAt(days(d))), partial: partial.map((d) => nameAt(days(d))) });
    const status = emptyStatus();
    status.created_at = at(days(60)).toISOString();
    status.last_tick_at = at(0.25).toISOString();
    status.catalog_head = head;
    const sets = () => listCompleteSets(out, { nowMs: T0.getTime() });
    return {
      out, sink, status, sets,
      run: (over = {}) => runOffsiteRetention({
        retention: { retainDays: 7, keepNewest, mode: "apply" }, sink, status, statusUsable: true, localSets: localSets ?? sets(), catalogFile: catalogFile ?? join(state, CATALOG_FILE), outDir: out,
        intervalMs: D, now: () => new Date(T0), prepare: (dir) => prepareSetForOffsite(dir, { recipient: RECIPIENT, encryptManifest: fakeEncryptManifest }), ...over
      })
    };
  }

  it("ren funksjon: uten KEEP_NEWEST bekreftede slettes ingenting; ubekreftede navn blant de nyeste flytter ikke grensen", () => {
    const list = names(40, 30, 20, 10, 9, 8, 1);
    const pick = (confirmed, more = {}) => offsiteSetsToPrune({ names: list, confirmed, retainDays: 7, keepNewest: 2, nowMs: T0.getTime(), maxPerRun: 100, ...more });
    expect(pick(new Set())).toEqual([]);
    expect(pick(new Set(names(1)))).toEqual([]);
    expect(pick(new Set(names(1, 10)))).toEqual(names(40, 30, 20)); // grensen er det 2. nyeste BEKREFTEDE (10 d), ikke det 2. nyeste navnet (8 d)
    expect(pick(new Set(names(20, 30)))).toEqual(names(40)); // bekreftede kan ligge langt tilbake: bare det som er eldre enn det 2. nyeste av dem
    expect(offsiteSetsToPrune({ names: list, retainDays: 7, keepNewest: 2, nowMs: T0.getTime() })).toEqual([]); // ingen bekreftelse oppgitt = ingenting
  });

  it("delvis opplastede sett blant de nyeste teller ikke: det komplette settet som ellers ville blitt slettet, overlever", async () => {
    const s = scene({ localDays: [1, 8, 9, 10, 20, 30], remoteDays: [40, 30, 20, 10, 9, 8, 1], partial: [9, 8, 20], keepNewest: 3 });
    const r = await s.run();
    expect(r).toMatchObject({ state: "ok", removed: names(40) }); // bekreftet: 1, 10 og 30 -> bare det som er eldre enn 30 d
    expect([...s.sink.state.remote].sort()).toEqual(names(30, 20, 10, 9, 8, 1));
  });

  it("færre bekreftede enn KEEP_NEWEST: paused too_few_confirmed_sets, ingen remove", async () => {
    const s = scene({ localDays: [1, 8, 9, 10], remoteDays: [40, 30, 20, 10, 9, 8, 1], partial: [10, 9, 8] });
    await expect(s.run()).resolves.toMatchObject({ state: "paused", code: "too_few_confirmed_sets", selected: [], removed: [] });
    expect(s.sink.state.removes).toEqual([]);
  });

  it("size_only og checksum_dry_run bekrefter ALDRI, og kjøringen stopper å spørre etter første slike svar", async () => {
    for (const verification of ["size_only", "checksum_dry_run"]) {
      const s = scene({ localDays: [1, 8, 9, 10, 20, 30, 40], remoteDays: [40, 30, 20, 10, 9, 8, 1] });
      s.sink.state.verification = verification;
      await expect(s.run(), verification).resolves.toMatchObject({ state: "paused", code: "too_few_confirmed_sets", removed: [] });
      expect(s.sink.state.removes, verification).toEqual([]);
      expect(s.sink.state.verifies.length, verification).toBeLessThanOrEqual(2); // nyeste (pliktkontrollen) + ett til: målet kan ikke gi SHA-256
    }
  });

  it("ett size_only-svar holder: verken det nyeste settet eller et eldre teller uten SHA-256", async () => {
    for (const days_ of [1, 8]) {
      const s = scene({ localDays: [1, 8, 9, 10, 20], remoteDays: [40, 30, 20, 10, 9, 8, 1] });
      s.sink.state.sizeOnly.add(nameAt(days(days_)));
      await expect(s.run(), `${days_} d`).resolves.toMatchObject({ state: "paused", code: "too_few_confirmed_sets", removed: [] });
      expect(s.sink.state.removes, `${days_} d`).toEqual([]);
    }
  });

  it("i tikket: size_only ved sending, etterfylling eller etterfyllingskontroll bekrefter ikke settet for retensjonen", async () => {
    const cases = [
      { what: "sending av det nyeste", keep: "2", local: [1], remote: REMOTE_DAYS, sizeOnly: 0 },
      { what: "etterfylling av et manglende sett", keep: "3", local: [1, 9], remote: [40, 30, 20, 10, 1], sizeOnly: 9 },
      { what: "kontroll av et sett som finnes", keep: "3", local: [1, 9], remote: [40, 30, 20, 10, 9, 1], sizeOnly: 9 }
    ];
    for (const c of cases) {
      const sink = memorySink({ remote: c.remote.map((d) => nameAt(days(d))) });
      sink.state.sizeOnly.add(nameAt(days(c.sizeOnly)));
      const h = harness({ env: { ...APPLY, JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: c.keep }, sink, local: c.local });
      await h.tick();
      expect(h.status().offsite_retention, c.what).toMatchObject({ state: "paused", code: "too_few_confirmed_sets", removed: 0 });
      expect(sink.state.removes, c.what).toEqual([]);
    }
  });

  it("i tikket: en kontroll som feiler av annet enn innholdsavvik (nettverk, frist) gir ingen ny sending", async () => {
    const sink = remoteOld();
    sink.state.unreachable.add(nameAt(days(1)));
    const h = harness({ env: APPLY, sink, local: [1] });
    await h.tick();
    expect(sink.state.pushes).toEqual([nameAt(0)]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "offsite_backfill_check_failed", set: nameAt(days(1)) }));
  });

  it("uten lokal kopi teller et sett bare med filsummer i katalogen (sendt med SHA-256, ikke slettet siden) - og verifiseres mot dem", async () => {
    const source = tempDir("ops2b-fix-src-");
    const old = makeSet(source, at(days(10)));
    const older = makeSet(source, at(days(20)));
    const prepared = await prepareSetForOffsite(old.dir, { recipient: RECIPIENT, encryptManifest: fakeEncryptManifest });
    const preparedOlder = await prepareSetForOffsite(older.dir, { recipient: RECIPIENT, encryptManifest: fakeEncryptManifest });
    const catalogWith = (write) => {
      const file = join(tempDir("ops2b-fix-cat-"), CATALOG_FILE);
      let head = null;
      const rec = openCatalogRecorder({ file, now: () => new Date(T0), onHead: (h) => { head = h; } });
      write(rec);
      return { catalogFile: file, head };
    };
    const confirm = (rec, set, p, verification = "sha256") => rec.offsiteConfirmed(set.name, { adapter: "local", verification, files: p.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) }, at(days(5)).toISOString());
    const run = (cat) => scene({ localDays: [1], remoteDays: [40, 30, 20, 10, 1], keepNewest: 2, ...cat }).run();

    // uten katalog: bare det lokale settet er bekreftet
    await expect(run({})).resolves.toMatchObject({ state: "paused", code: "too_few_confirmed_sets" });
    const good = catalogWith((rec) => confirm(rec, old, prepared));
    const s = scene({ localDays: [1], remoteDays: [40, 30, 20, 10, 1], keepNewest: 2, ...good });
    await expect(s.run()).resolves.toMatchObject({ state: "ok", removed: names(40, 30, 20) });
    expect(s.sink.state.verified.at(-1)).toMatchObject({ name: old.name, files: prepared.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) });
    // bekreftelse uten filsummer (slik `sync` fører fra statusen), size_only-bekreftelse eller senere sletting teller ikke
    for (const [label, write] of [
      ["uten filsummer", (rec) => rec.offsiteConfirmed(old.name, { adapter: "local", verification: "sha256" }, at(days(5)).toISOString())],
      ["size_only", (rec) => confirm(rec, old, prepared, "size_only")],
      ["slettet siden", (rec) => { confirm(rec, old, prepared); rec.prunedOffsite(old.name, "local"); }]
    ]) {
      await expect(run(catalogWith(write)), label).resolves.toMatchObject({ state: "paused", code: "too_few_confirmed_sets" });
    }
    // to bekreftede uten lokal kopi og KEEP_NEWEST=3: grensen er det tredje nyeste bekreftede (20 d)
    const both = catalogWith((rec) => { confirm(rec, older, preparedOlder); confirm(rec, old, prepared); });
    await expect(scene({ localDays: [1], remoteDays: [40, 30, 20, 10, 1], keepNewest: 3, ...both }).run()).resolves.toMatchObject({ removed: names(40, 30) });
  });

  it("i tikket sendes delvis opplastede sett PÅ NYTT (navnet i målet er ikke nok) til KEEP_NEWEST er bekreftet", async () => {
    const sink = memorySink({ remote: REMOTE_DAYS.map((d) => nameAt(days(d))), partial: names(8, 9) });
    const h = harness({ env: { ...APPLY, JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "4" }, sink, local: [1, 8, 9] });
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK });
    expect(sink.state.pushes).toEqual([nameAt(0), nameAt(days(8)), nameAt(days(9))]);
    expect([...sink.state.partial]).toEqual([]);
    expect(h.status().offsite_retention).toMatchObject({ state: "ok", removed: 3 }); // 0, 1, 8 og 9 bekreftet -> bare det som er eldre enn 9 d
    expect(sink.state.removes).toEqual(names(40, 30, 20));
    expect(sink.state.verified.map((p) => p.name).filter((n) => n !== nameAt(0))).toEqual([nameAt(days(1)), nameAt(days(8)), nameAt(days(9))]); // ingen dobbeltlesing i retensjonen
  });

  it("uten RETAIN_DAYS er etterfyllingen uendret: et navn som finnes i målet, sendes ikke igjen", async () => {
    const sink = memorySink({ remote: REMOTE_DAYS.map((d) => nameAt(days(d))), partial: names(8, 9) });
    const h = harness({ sink, local: [1, 8, 9] });
    await h.tick();
    expect(sink.state.pushes).toEqual([nameAt(0)]);
    expect(sink.state.verifies).toEqual([]);
  });

  it("langt brudd med avbrutte opplastinger: ved hver sletting finnes det minst KEEP_NEWEST komplette, nyere sett - og de sendes på nytt etterpå", async () => {
    const KEEP = 3;
    const sink = memorySink();
    const violations = [];
    const push = sink.push;
    const remove = sink.remove;
    let outage = false;
    sink.push = async (prepared) => {
      if (outage) { sink.state.remote.add(prepared.name); sink.state.partial.add(prepared.name); throw new OffsiteError("offsite_failed", "brutt midt i"); }
      return push(prepared);
    };
    sink.remove = async (name) => {
      const newerComplete = [...sink.state.remote].filter((n) => n > name && !sink.state.partial.has(n)).length;
      if (newerComplete < KEEP) violations.push({ name, newerComplete });
      return remove(name);
    };
    const h = harness({ env: { ...APPLY, JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "5", JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: String(KEEP) }, sink });
    const made = [];
    for (let d = 1; d <= 24; d += 1) {
      outage = d >= 8 && d <= 17;
      await h.tick();
      made.push(nameAt(-24 * (d - 1)));
      h.advance(D);
    }
    expect(violations).toEqual([]);
    expect(made.slice(-KEEP).every((n) => sink.state.remote.has(n) && !sink.state.partial.has(n))).toBe(true);
    expect(sink.state.removes.length).toBeGreaterThan(0); // retensjonen kom i gang igjen etter bruddet
  });
});
