import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError } from "../lib/env.mjs";
import { OffsiteError, prepareSetForOffsite } from "../lib/offsite.mjs";
import { loadScheduleConfig } from "../lib/config.mjs";
import {
  EXIT, FETCH_FALLBACK_MAX_BYTES, ScheduleError, backupDecision, buildDefaultDeps, dropFutureTimestamps, findFutureSets, findHollowSets, findOrphanSets, findStaleTempDirs, listCompleteSets, offsiteDecision, retryDelayMs,
  runTick, setFileProblems, setNameMs, setsToPrune, verifyDecision
} from "../lib/schedule.mjs";
import { buildVerifyReport, emptyStatus, readStatusFile } from "../lib/state.mjs";
import { RECIPIENT, cleanupTempDirs, fakeEncryptManifest, hoursAgo, makeSet, tempDir } from "./helpers.mjs";

afterAll(cleanupTempDirs);
const T0 = new Date("2026-10-09T02:00:00.000Z");
const H = 3_600_000;
const D = 24 * H;
const PASSWORD = "test-admin-pw-12345";

function fakeSink({ remote = [] } = {}) {
  const state = { remote: new Set(remote), pushes: [], fetches: [], fetchOptions: [], failWith: null, listFails: false };
  return {
    state, adapter: "local", label: "local:fake",
    list: async () => { if (state.listFails) throw new OffsiteError("offsite_failed", "list feilet"); return [...state.remote].sort(); },
    push: async (prepared) => {
      if (state.failWith) throw state.failWith;
      state.pushes.push(prepared);
      state.remote.add(prepared.name);
      return { verification: "sha256", files: prepared.files.length, bytes: prepared.bytes };
    },
    verify: async (prepared) => ({ verification: "sha256", files: prepared.files.length, bytes: prepared.bytes }),
    fetch: async (name, dest, options) => {
      state.fetches.push(name);
      state.fetchOptions.push(options);
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, "jarvis.dump.age"), "x");
      return ["jarvis.dump.age"];
    }
  };
}

/** Et komplett testoppsett: ekte filsystem (temp), falsk klokke, falsk backup/verify/sink/heartbeat. Ingen nettverk, ingen Postgres. */
function harness({ flags = {}, env = {}, sink = null, identity = false, noHeartbeat = false } = {}) {
  const out = tempDir("wpc2-out-");
  let current = new Date(T0);
  const now = () => new Date(current);
  const identityFile = join(tempDir("wpc2-id-"), "identity.txt");
  writeFileSync(identityFile, "AGE-SECRET-KEY-1TESTTESTTESTTESTTESTTESTTESTTESTTESTTESTTESTTESTTEST\n");
  const baseEnv = { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT, JARVIS_DB_ADMIN_PASSWORD: PASSWORD, ...(identity ? { JARVIS_BACKUP_VERIFY_IDENTITY_FILE: identityFile } : {}), ...env };
  const config = loadScheduleConfig({ out, mode: "direct", ...flags }, baseEnv);
  const logs = [];
  const h = {
    out, config, logs, sink, env: baseEnv, backupCalls: 0, verifyCalls: [], hb: [], hbOk: true, backupError: null, verifyResult: null, now, identityFile,
    advance: (ms) => { current = new Date(current.getTime() + ms); },
    set: (date) => { current = new Date(date); },
    status: () => readStatusFile(config.statusFile).status,
    exported: () => (config.exportDir ? JSON.parse(readFileSync(join(config.exportDir, "backup-status.json"), "utf8")) : null),
    deps(extra = {}) {
      return buildDefaultDeps(config, baseEnv, {
        now,
        log: (level, event, fields) => logs.push({ level, event, ...fields }),
        sink: h.sink,
        backup: async () => {
          h.backupCalls += 1;
          if (h.backupError) throw h.backupError;
          return { name: makeSet(out, now()).name };
        },
        verify: async ({ setDir, identityFile: id }) => {
          h.verifyCalls.push({ setDir, existedAtCall: existsSync(setDir), identityFile: id });
          return h.verifyResult ?? { exitCode: 0, report: { ok: true, stage: "complete", databases: [{ database: "jarvis", ok: true, tables_restored: 12, total_rows_expected: 340 }, { database: "infisical", ok: true, tables_restored: 3, total_rows_expected: 7 }] } };
        },
        heartbeat: noHeartbeat ? undefined : {
          configured: true,
          start: async () => { h.hb.push("start"); return { ok: true }; },
          success: async () => { h.hb.push("success"); return { ok: h.hbOk }; },
          fail: async () => { h.hb.push("fail"); return { ok: h.hbOk }; },
          last: () => ({ last_ping_at: now().toISOString(), last_ping_kind: h.hb.at(-1) ?? null, last_ping_ok: h.hbOk, last_error_code: h.hbOk ? null : "heartbeat_failed" })
        },
        prepareSet: (dir, opts) => prepareSetForOffsite(dir, { ...opts, encryptManifest: fakeEncryptManifest }),
        materializeManifest: async (dir) => { writeFileSync(join(dir, "manifest.json"), "{}"); return true; },
        ...extra
      });
    },
    tick: (extra = {}) => runTick(config, h.deps(extra), baseEnv)
  };
  return h;
}

/**
 * Et system som HAR kjørt før: en gyldig statusfil fra forrige tikk. Uten den er det en første kjøring (eller en nullstilt status), og retensjonen pauses bevisst til et bevis er registrert
 * (review runde 2, M4) - tester av ordinær sletting må derfor starte fra en kjørt tilstand.
 */
function ranBefore(h, mutate = () => undefined) {
  const st = emptyStatus();
  st.created_at = new Date(T0.getTime() - 30 * D).toISOString();
  st.last_tick_at = new Date(T0.getTime() - 15 * 60_000).toISOString();
  mutate(st);
  mkdirSync(dirname(h.config.statusFile), { recursive: true });
  writeFileSync(h.config.statusFile, JSON.stringify(st));
}

describe("WP-C2 forfalt-beslutninger (rene funksjoner)", () => {
  const status = emptyStatus();
  const base = { roleEnabled: true, force: false, status, nowMs: T0.getTime(), intervalMs: D };

  it("backup: ingen sett = forfalt; ferskt = ikke; grensen er intervall minus 2 min toleranse (ingen drift, men tåler cron-jitter)", () => {
    expect(backupDecision({ ...base, newestMs: null })).toEqual({ due: true, reason: "no_backup_exists" });
    expect(backupDecision({ ...base, newestMs: T0.getTime() - 2 * H })).toEqual({ due: false, reason: "fresh" });
    expect(backupDecision({ ...base, newestMs: T0.getTime() - D + 2 * 60_000 + 1 }).due).toBe(false);
    expect(backupDecision({ ...base, newestMs: T0.getTime() - D + 2 * 60_000 })).toEqual({ due: true, reason: "interval_elapsed" });
    expect(backupDecision({ ...base, newestMs: T0.getTime() - 30 * H })).toMatchObject({ due: true });
  });

  it("backup: rollen av = aldri; --force overstyrer fersk og backoff; backoff stopper et nytt forsøk", () => {
    expect(backupDecision({ ...base, roleEnabled: false, newestMs: null })).toEqual({ due: false, reason: "role_disabled" });
    expect(backupDecision({ ...base, force: true, newestMs: T0.getTime() - 1000 })).toEqual({ due: true, reason: "forced" });
    const failing = emptyStatus();
    failing.backup.retry_after = new Date(T0.getTime() + 10 * 60_000).toISOString();
    expect(backupDecision({ ...base, status: failing, newestMs: T0.getTime() - 30 * H })).toEqual({ due: false, reason: "retry_backoff" });
    expect(backupDecision({ ...base, status: failing, force: true, newestMs: null })).toMatchObject({ due: true });
    failing.backup.retry_after = new Date(T0.getTime() - 1).toISOString();
    expect(backupDecision({ ...base, status: failing, newestMs: null })).toMatchObject({ due: true });
  });

  it("retry-backoff dobler opp til 8x: 30, 60, 120, 240, 240 min", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => retryDelayMs(n, 30 * 60_000) / 60_000)).toEqual([30, 60, 120, 240, 240, 240]);
  });

  it("off-site: aldri uten adapter; nytt sett/forrige feilet/ny kontroll er forfalt; i synk er ikke forfalt", () => {
    const o = { roleEnabled: true, sinkPresent: true, force: false, newestName: "jarvis-backup-20261009T020000Z", status: emptyStatus(), nowMs: T0.getTime(), reverifyMs: 7 * D };
    expect(offsiteDecision({ ...o, sinkPresent: false })).toEqual({ due: false, reason: "not_configured" });
    expect(offsiteDecision({ ...o, newestName: null })).toEqual({ due: false, reason: "no_set" });
    expect(offsiteDecision(o)).toEqual({ due: true, reason: "new_set" });
    const synced = emptyStatus();
    Object.assign(synced.offsite, { state: "ok", last_set: o.newestName, last_verified_at: new Date(T0.getTime() - 2 * D).toISOString() });
    expect(offsiteDecision({ ...o, status: synced })).toEqual({ due: false, reason: "in_sync" });
    expect(offsiteDecision({ ...o, status: synced, nowMs: T0.getTime() + 6 * D + 23 * H })).toMatchObject({ due: true, reason: "periodic_reverify" });
    synced.offsite.state = "failed";
    expect(offsiteDecision({ ...o, status: synced })).toMatchObject({ due: true, reason: "previous_attempt_failed" });
    synced.offsite.retry_after = new Date(T0.getTime() + 60_000).toISOString();
    expect(offsiteDecision({ ...o, status: synced })).toEqual({ due: false, reason: "retry_backoff" });
  });

  it("restore-verify: kun med identitet; aldri verifisert/uke gammel er forfalt; feilet venter på backoff", () => {
    const v = { roleEnabled: true, identityConfigured: true, force: false, hasSet: true, status: emptyStatus(), nowMs: T0.getTime(), intervalMs: 7 * D };
    expect(verifyDecision({ ...v, identityConfigured: false })).toEqual({ due: false, reason: "not_configured" });
    expect(verifyDecision({ ...v, hasSet: false })).toEqual({ due: false, reason: "no_set" });
    expect(verifyDecision(v)).toEqual({ due: true, reason: "never_verified" });
    const ok = emptyStatus();
    Object.assign(ok.restore_verify, { state: "ok", last_success_at: new Date(T0.getTime() - 3 * D).toISOString() });
    expect(verifyDecision({ ...v, status: ok })).toEqual({ due: false, reason: "fresh" });
    expect(verifyDecision({ ...v, status: ok, nowMs: T0.getTime() + 4 * D })).toEqual({ due: true, reason: "interval_elapsed" });
    ok.restore_verify.state = "failed";
    ok.restore_verify.retry_after = new Date(T0.getTime() + H).toISOString();
    expect(verifyDecision({ ...v, status: ok })).toEqual({ due: false, reason: "retry_backoff" });
    expect(verifyDecision({ ...v, status: ok, force: true })).toEqual({ due: true, reason: "forced" });
  });

  it("retensjon: eldre enn N dager fjernes, men det nyeste beholdes ALLTID (også med retain 0 dager)", () => {
    const sets = [40, 35, 10, 1].map((d) => ({ name: `s${d}`, dir: `/x/s${d}`, createdMs: T0.getTime() - d * D }));
    expect(setsToPrune(sets, 30, T0.getTime()).map((s) => s.name)).toEqual(["s40", "s35"]);
    expect(setsToPrune(sets, 0, T0.getTime() + 400 * D).map((s) => s.name)).toEqual(["s40", "s35", "s10"]);
    expect(setsToPrune([sets[0]], 1, T0.getTime())).toEqual([]);
  });
});

describe("WP-C2 tick: planlagt backup (falsk backup/klokke, ekte filsystem)", () => {
  it("første kjøring: tar backup, skriver status (0600) + eksport (0644), pinger start→suksess, exit 0", async () => {
    const exportDir = join(tempDir("wpc2-exp-"), "pub");
    const h = harness({ flags: { "status-export-dir": exportDir } });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, outcome: "ok", actions: ["backup"], failed: [] });
    expect(h.backupCalls).toBe(1);
    expect(h.hb).toEqual(["start", "success"]);
    expect(statSync(h.config.statusFile).mode & 0o777).toBe(0o600);
    const s = h.status();
    expect(s).toMatchObject({ created_at: T0.toISOString(), last_tick_at: T0.toISOString(), backup: { last_success_at: T0.toISOString(), consecutive_failures: 0, last_error_code: null }, offsite: { state: "not_configured", adapter: null } });
    expect(s.backup.last_set).toMatch(/^jarvis-backup-20261009T020000Z$/);
    expect(s.backup.size_bytes).toBeGreaterThan(0);
    expect(s.restore_verify.state).toBe("not_configured");
    expect(statSync(join(exportDir, "backup-status.json")).mode & 0o777).toBe(0o644);
    const pub = h.exported();
    expect(pub).toMatchObject({ schema: 1, backup: { state: "ok", sets_on_disk: 1, interval_hours: 24, last_set: s.backup.last_set }, offsite: { state: "not_configured" }, heartbeat: { configured: true, last_ping_ok: true } });
    expect(readdirSync(h.out).filter((n) => n.endsWith(".lock") || n.endsWith(".tmp") || n.endsWith(".takeover"))).toEqual([]); // låsen er frigitt
  });

  it("idempotent: et nytt tikk uten forfall gjør INGENTING (ingen backup, ingen heartbeat, stille), men fornyer last_tick_at og eksporten", async () => {
    const exportDir = tempDir("wpc2-exp-");
    const h = harness({ flags: { "status-export-dir": exportDir } });
    await h.tick();
    h.hb.length = 0;
    h.logs.length = 0;
    h.advance(15 * 60_000);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, outcome: "nothing_due", actions: [] });
    expect(h.backupCalls).toBe(1);
    expect(h.hb).toEqual([]);
    expect(h.logs.filter((l) => l.level !== "debug")).toEqual([]);
    expect(h.status().last_tick_at).toBe(new Date(T0.getTime() + 15 * 60_000).toISOString());
    expect(h.exported().generated_at).toBe(new Date(T0.getTime() + 15 * 60_000).toISOString());
  });

  it("intervallet styrer: 23 t 57 min senere = ikke forfalt, 23 t 58 min = forfalt (ny backup)", async () => {
    const h = harness();
    await h.tick();
    h.advance(D - 2 * 60_000 - 1);
    expect((await h.tick()).actions).toEqual([]);
    h.advance(1);
    const r = await h.tick();
    expect(r.actions).toEqual(["backup"]);
    expect(h.backupCalls).toBe(2);
    h.set(new Date(T0.getTime() + 3 * D));
    expect((await h.tick()).actions).toEqual(["backup"]);
  });

  it("konfigurerbart intervall (JARVIS_BACKUP_INTERVAL_HOURS)", async () => {
    const h = harness({ env: { JARVIS_BACKUP_INTERVAL_HOURS: "6" } });
    await h.tick();
    h.advance(5 * H);
    expect((await h.tick()).actions).toEqual([]);
    h.advance(61 * 60_000);
    expect((await h.tick()).actions).toEqual(["backup"]);
  });

  it("et sett tatt av den gamle nas-backup.sh-cronen teller som ferskt (settene på disk er autoriteten, ikke statusfilen)", async () => {
    const h = harness();
    makeSet(h.out, hoursAgo(T0, 2));
    const r = await h.tick();
    expect(r.outcome).toBe("nothing_due");
    expect(h.backupCalls).toBe(0);
  });

  it("korrupt statusfil: logges høyt, tikket fortsetter og utleder alt fra settene på disk", async () => {
    const h = harness();
    makeSet(h.out, hoursAgo(T0, 2));
    writeFileSync(h.config.statusFile, "{ halv fil");
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, outcome: "nothing_due" });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "status_file_unusable", problem: "corrupt" }));
    expect(h.status().created_at).toBe(T0.toISOString()); // skrevet på nytt og gyldig
  });

  it("backup feiler: exit 2, /fail-ping, feilkode + REDIGERT tekst (aldri DB-passordet), teller + backoff 30 → 60 min; suksess nullstiller", async () => {
    const h = harness();
    h.backupError = new ScheduleError("backup_failed", `pg_dump: FATAL password authentication failed (PGPASSWORD=${PASSWORD}) at https://x.example/secret`);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.BACKUP_FAILED, outcome: "failed", failed: ["backup"] });
    expect(h.hb).toEqual(["start", "fail"]);
    let s = h.status();
    expect(s.backup).toMatchObject({ consecutive_failures: 1, last_error_code: "backup_failed", retry_after: new Date(T0.getTime() + 30 * 60_000).toISOString() });
    expect(s.backup.last_error).toContain("password authentication failed");
    expect(JSON.stringify(s)).not.toContain(PASSWORD);
    expect(readFileSync(h.config.statusFile, "utf8")).not.toMatch(/x\.example/);

    h.advance(10 * 60_000); // innenfor backoff: ikke forsøk, men forfalt (ingen backup finnes) => exit 3
    const mid = await h.tick();
    expect(mid).toMatchObject({ exitCode: EXIT.OVERDUE, outcome: "overdue", actions: [] });
    expect(h.backupCalls).toBe(1);

    h.advance(21 * 60_000); // 31 min etter første feil: nytt forsøk, feiler igjen => 60 min backoff
    await h.tick();
    s = h.status();
    expect(h.backupCalls).toBe(2);
    expect(s.backup).toMatchObject({ consecutive_failures: 2, retry_after: new Date(h.now().getTime() + 60 * 60_000).toISOString() });

    h.backupError = null;
    h.advance(61 * 60_000);
    expect((await h.tick()).exitCode).toBe(EXIT.OK);
    expect(h.status().backup).toMatchObject({ consecutive_failures: 0, retry_after: null, last_error_code: null, last_error: null });
    expect(h.logs.some((l) => JSON.stringify(l).includes(PASSWORD))).toBe(false);
  });

  const restoreFails = { exitCode: 2, report: { ok: false, stage: "restore", error: "restore step failed", databases: [] } };
  // Verifiseringen når over ett døgns ventetid allerede med standardoppsettet (6, 12, 24, 48 t); backup og off-site når dit med en lang grunnventetid.
  const LONG_RETRY = { JARVIS_BACKUP_RETRY_MINUTES: "720" };
  const REPEATED_FAILURES = [
    ["backup", "backup", { env: LONG_RETRY }, (h) => { h.backupError = new ScheduleError("backup_failed", "disk full"); }],
    ["offsite", "offsite", { env: LONG_RETRY, sink: fakeSink() }, (h) => { makeSet(h.out, hoursAgo(T0, 1)); h.sink.state.failWith = new OffsiteError("offsite_failed", "mål borte"); }],
    ["restore_verify", "verify", { identity: true }, (h) => { makeSet(h.out, hoursAgo(T0, 1)); h.verifyResult = restoreFails; }]
  ];
  for (const [section, action, setup, breakIt] of REPEATED_FAILURES) {
    it(`mange feil på rad (${section}): ventetiden holder til neste forsøk (retry_after forkastes ikke), og tikket imellom forsøker ikke igjen`, async () => {
      const h = harness(setup);
      breakIt(h);
      for (let attempt = 1; attempt <= 6; attempt++) {
        expect((await h.tick()).actions, `forsøk ${attempt}`).toContain(action);
        const retryAfter = h.status()[section].retry_after;
        expect(h.status()[section].consecutive_failures).toBe(attempt);
        h.advance(15 * 60_000);
        expect((await h.tick()).actions, `tikket etter forsøk ${attempt}`).not.toContain(action);
        expect(h.status()[section].retry_after).toBe(retryAfter);
        h.set(retryAfter);
      }
      expect(h.logs.filter((l) => l.event === "status_timestamps_in_future_dropped")).toEqual([]);
    });
  }

  it("ventetiden kappes under grensen for hva et tikk godtar, også med største tillatte grunnventetid", () => {
    for (const failures of [1, 2, 4, 99]) {
      const delay = retryDelayMs(failures, 1440 * 60_000);
      expect(delay).toBeLessThanOrEqual(D - 5 * 60_000);
      const status = emptyStatus();
      for (const section of [status.backup, status.offsite, status.restore_verify]) section.retry_after = new Date(T0.getTime() + delay).toISOString();
      expect(dropFutureTimestamps(status, T0.getTime() - 5 * 60_000)).toEqual([]); // klokken stilt 5 min tilbake
    }
  });

  describe("hjerteslaget følger restore-verifiseringen", () => {
    const receipt = (h, ok) => writeFileSync(join(h.config.stateDir, "restore-verify-report.json"), JSON.stringify(buildVerifyReport({
      finished_at: new Date(h.now().getTime() - 60_000).toISOString(), ok, set: listCompleteSets(h.out).at(-1).name, duration_s: 1, source: "offsite", error_code: ok ? null : "verify_failed"
    })));
    const failedBefore = (h, over = {}) => ranBefore(h, (st) => {
      Object.assign(st.restore_verify, {
        state: "failed", reported_by: "local", last_attempt_at: new Date(T0.getTime() - H).toISOString(), retry_after: new Date(T0.getTime() + 5 * H).toISOString(), last_error_code: "verify_failed", consecutive_failures: 1, ...over
      });
    });

    it("NAS med PC-ens feilkvittering: /fail med en gang den flettes inn og i senere tikk; success igjen etter en vellykket kvittering", async () => {
      const h = harness();
      ranBefore(h);
      makeSet(h.out, hoursAgo(T0, 1));
      expect((await h.tick()).actions).toEqual([]);
      expect(h.hb).toEqual([]); // ingenting å gjøre og ingen kvittering: stille
      receipt(h, false);
      h.advance(15 * 60_000);
      expect((await h.tick()).actions).toEqual([]);
      expect(h.hb).toEqual(["fail"]);
      expect(h.status().heartbeat).toMatchObject({ last_ping_kind: "fail" });
      h.advance(15 * 60_000);
      await h.tick();
      expect(h.hb).toEqual(["fail"]); // kun tikket som fletter den inn: ikke ett ping per tikk
      h.advance(D);
      expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK, actions: ["backup"], failed: [] });
      expect(h.hb).toEqual(["fail", "start", "fail"]);
      h.advance(15 * 60_000);
      receipt(h, true);
      expect((await h.tick()).actions).toEqual([]);
      expect(h.hb).toEqual(["fail", "start", "fail"]); // en god kvittering alene sender ikke success - det gjør neste tikk som har arbeid
      h.advance(D);
      await h.tick();
      expect(h.hb.slice(-2)).toEqual(["start", "success"]);
    });

    it("egen feil mellom forsøkene: et tikk som ellers lykkes sender /fail til en verifisering har lyktes", async () => {
      const h = harness({ identity: true });
      failedBefore(h);
      expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK, actions: ["backup"], failed: [] });
      expect(h.hb).toEqual(["start", "fail"]);
      h.set(h.status().restore_verify.retry_after);
      expect((await h.tick()).actions).toEqual(["verify"]);
      expect(h.hb.slice(-2)).toEqual(["start", "success"]);
    });

    it("klokken stilt tilbake etter en feilkvittering: «failed» står (/fail og sletteperren beholdes) til en ny verifisering lykkes", async () => {
      const h = harness(); // NAS: ingen privatnøkkel, kun kvitteringer utenfra
      ranBefore(h);
      for (let i = 0; i < 12; i++) makeSet(h.out, new Date(T0.getTime() - (40 + i) * D)); // eldre enn retensjonen
      makeSet(h.out, hoursAgo(T0, 1));
      receipt(h, false);
      await h.tick();
      expect(h.status().restore_verify.state).toBe("failed");
      h.advance(-2 * H);
      const after = await h.tick();
      expect(h.status().restore_verify).toMatchObject({ state: "failed", last_attempt_at: null });
      expect(after.retention).toMatchObject({ paused: "verify_failing", pruned: 0 });
      expect(h.hb.slice(-2)).toEqual(["start", "fail"]);
      h.advance(3 * H);
      receipt(h, true);
      await h.tick();
      expect(h.status().restore_verify.state).toBe("ok");
      h.advance(D);
      expect((await h.tick()).retention.paused).toBeNull();
      expect(h.hb.slice(-2)).toEqual(["start", "success"]);
    });

    it("klokken stilt tilbake etter en egen feil: «failed» står til det nye forsøket lykkes", async () => {
      const h = harness({ identity: true });
      failedBefore(h);
      h.advance(-2 * H);
      const after = await h.tick();
      expect(h.status().restore_verify).toMatchObject({ state: "failed", last_attempt_at: null });
      expect(after).toMatchObject({ actions: ["backup"], retention: { paused: "verify_failing" } });
      expect(h.hb).toEqual(["start", "fail"]);
      h.set(h.status().restore_verify.retry_after);
      expect((await h.tick()).actions).toEqual(["verify"]);
      expect(h.status().restore_verify.state).toBe("ok");
      expect(h.hb.slice(-2)).toEqual(["start", "success"]);
    });

    it("en gammel egen feil låser ikke /fail når verify-rollen er av; en kvittering utenfra teller uansett", async () => {
      const off = harness({ flags: { roles: "backup" } });
      failedBefore(off);
      await off.tick();
      expect(off.hb).toEqual(["start", "success"]);
      const external = harness({ flags: { roles: "backup" } });
      failedBefore(external, { reported_by: "external_verifier" });
      await external.tick();
      expect(external.hb).toEqual(["start", "fail"]);
    });
  });

  it("tidsavbrudd i backup får egen feilkode; en backup som meldte OK uten komplett sett på disk regnes som feil", async () => {
    const h = harness();
    h.backupError = new ScheduleError("backup_timeout", "backup brukte mer enn 240 min");
    await h.tick();
    expect(h.status().backup.last_error_code).toBe("backup_timeout");
    h.backupError = null;
    h.advance(31 * 60_000);
    await h.tick({ backup: async () => ({ name: "jarvis-backup-20261009T999999Z" }) });
    expect(h.status().backup).toMatchObject({ last_error_code: "backup_failed", consecutive_failures: 2 });
  });

  it("forfalt (> 1,5 × intervall) uten at tikket tok backup (backoff) gir exit 3; en ferdig tatt backup gir aldri `overdue`", async () => {
    const h = harness();
    makeSet(h.out, hoursAgo(T0, 40));
    const st = emptyStatus();
    st.backup.retry_after = new Date(T0.getTime() + H).toISOString();
    st.backup.consecutive_failures = 1;
    writeFileSync(h.config.statusFile, JSON.stringify(st));
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OVERDUE, outcome: "overdue", actions: [] });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "error", event: "backup_overdue" }));
    h.advance(2 * H);
    expect((await h.tick()).exitCode).toBe(EXIT.OK);
  });

  it("review F3 (mutant H2): et tikk som gjør noe men ender FORFALT (exit 3) sender /fail til monitoren - aldri `success`", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 40)); // eldre enn 1,5 × intervall
    const st = emptyStatus();
    st.backup.retry_after = new Date(T0.getTime() + H).toISOString(); // backup i backoff: tikket tar den ikke
    st.backup.consecutive_failures = 1;
    writeFileSync(h.config.statusFile, JSON.stringify(st));
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OVERDUE, outcome: "overdue", actions: ["verify"], failed: [] }); // verify kjørte og lyktes - men backupen er forfalt
    expect(h.verifyCalls).toHaveLength(1);
    expect(h.hb).toEqual(["start", "fail"]);
    expect(h.status().heartbeat).toMatchObject({ configured: true, last_ping_kind: "fail" });

    // motstykket: samme tikk uten forfall (backupen er fersk) sender `success`
    const fresh = harness({ identity: true });
    makeSet(fresh.out, hoursAgo(T0, 2));
    expect(await fresh.tick()).toMatchObject({ exitCode: EXIT.OK, actions: ["verify"] });
    expect(fresh.hb).toEqual(["start", "success"]);
  });

  it("lås: et levende tikk blokkerer (exit 0, ingenting kjører, ingen status skrevet); en lås fra en død prosess tas over", async () => {
    const h = harness();
    const lockFile = h.config.lockFile;
    writeFileSync(lockFile, `${JSON.stringify({ token: "annen", pid: process.pid, host: (await import("node:os")).hostname(), started_at: T0.toISOString() })}\n`);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, outcome: "skipped_lock_held" });
    expect(h.backupCalls).toBe(0);
    expect(existsSync(h.config.statusFile)).toBe(false);
    expect(existsSync(lockFile)).toBe(true); // den andres lås røres ikke
    writeFileSync(lockFile, `${JSON.stringify({ token: "dod", pid: 99_999_999, host: (await import("node:os")).hostname(), started_at: T0.toISOString() })}\n`);
    expect((await h.tick()).outcome).toBe("ok");
    expect(h.backupCalls).toBe(1);
  });

  it("låsen frigjøres også når et steg kaster uventet", async () => {
    const h = harness();
    await expect(h.tick({ prepareSet: undefined, backup: async () => { throw new Error("uventet"); } })).resolves.toMatchObject({ exitCode: EXIT.BACKUP_FAILED });
    expect(existsSync(h.config.lockFile)).toBe(false);
  });

  it("--dry-run: avgjør kun - ingen lås, ingen status, ingen backup, ingen ping", async () => {
    const h = harness({ flags: { "dry-run": true } });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, outcome: "dry_run", decisions: { backup: { due: true, reason: "no_backup_exists" } } });
    expect(readdirSync(h.out)).toEqual([]);
    expect(h.backupCalls).toBe(0);
    expect(h.hb).toEqual([]);
  });

  it("retensjon: gamle sett fjernes, de 7 nyeste beholdes uansett alder; hoppes over når kjeden er stille (gamle sett er alt vi har)", async () => {
    const h = harness();
    ranBefore(h);
    for (const d of [40, 35, 10]) makeSet(h.out, new Date(T0.getTime() - d * D));
    for (const d of [8, 7, 6, 5, 4, 3, 2]) makeSet(h.out, new Date(T0.getTime() - d * D));
    makeSet(h.out, hoursAgo(T0, 1));
    const r = await h.tick();
    expect(r.actions).toEqual([]);
    expect(listCompleteSets(h.out).map((s) => s.name.slice(14, 22))).toEqual(["20260929", "20261001", "20261002", "20261003", "20261004", "20261005", "20261006", "20261007", "20261009"]);
    expect(h.status().retention).toMatchObject({ last_pruned_count: 2, last_skipped_reason: null });

    const stale = harness();
    ranBefore(stale);
    for (const d of [60, 45]) makeSet(stale.out, new Date(T0.getTime() - d * D));
    stale.backupError = new ScheduleError("backup_failed", "nede");
    await stale.tick();
    expect(listCompleteSets(stale.out)).toHaveLength(2); // ingenting slettet mens backupene uteblir
    expect(stale.status().retention.last_skipped_reason).toBe("pipeline_stale");
  });

  it("foreldreløse settkataloger: BARE helt tomme kataloger eldre enn 12 t ryddes; ferske, ferdige, korrupte-manifest-sett og kataloger med innhold røres ikke (innholdet rapporteres hver gang)", async () => {
    const h = harness();
    ranBefore(h);
    makeSet(h.out, hoursAgo(T0, 1));
    const mk = (name, ageH, files = {}) => {
      const dir = join(h.out, name);
      mkdirSync(dir);
      for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
      const t = new Date(T0.getTime() - ageH * H);
      utimesSync(dir, t, t);
      return dir;
    };
    const old = mk("jarvis-backup-20261001T000000Z", 30); // tom og gammel: eneste som ryddes
    const withData = mk("jarvis-backup-20260930T000000Z", 30, { "x.age": "x" }); // avkortet dump uten manifest: kan være det eneste som er igjen
    const fresh = mk("jarvis-backup-20261009T013000Z", 0.5);
    const corrupt = mk("jarvis-backup-20260901T000000Z", 90, { "manifest.json": "{ikke json" });
    expect(findOrphanSets(h.out, T0.getTime())).toEqual([old]);
    await h.tick();
    expect(existsSync(old)).toBe(false);
    for (const kept of [withData, fresh, corrupt]) expect(existsSync(kept), kept).toBe(true);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "orphan_set_removed", set: "jarvis-backup-20261001T000000Z" }));
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "orphan_set_has_data", set: "jarvis-backup-20260930T000000Z", entries: 1 }));
    h.logs.length = 0;
    h.advance(15 * 60_000);
    await h.tick();
    expect(existsSync(withData)).toBe(true); // og rapporteres på nytt neste tikk
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "orphan_set_has_data", set: "jarvis-backup-20260930T000000Z" }));
  });

  it("en heartbeat som feiler påvirker aldri backupen: exit 0, men statusen sier ærlig at pinget feilet", async () => {
    const h = harness({ flags: { "status-export-dir": tempDir("wpc2-exp-") } });
    h.hbOk = false;
    const r = await h.tick();
    expect(r.exitCode).toBe(EXIT.OK);
    expect(h.status().heartbeat).toMatchObject({ configured: true, last_ping_ok: false, last_error_code: "heartbeat_failed" });
    expect(h.exported().heartbeat).toMatchObject({ last_ping_ok: false });
  });

  it("uten heartbeat-konfig (standard): ingenting pinges og statusen sier configured:false", async () => {
    const h = harness({ noHeartbeat: true });
    await h.tick();
    expect(h.status().heartbeat).toMatchObject({ configured: false, last_ping_at: null });
  });

  it("hemmeligheter havner aldri i status, eksport eller logg - selv når en feilmelding inneholder dem", async () => {
    const exportDir = tempDir("wpc2-exp-");
    const h = harness({ flags: { "status-export-dir": exportDir }, env: { JARVIS_BACKUP_HEARTBEAT_URL: "https://hc-ping.example/not-real-not-real-not-real" } });
    h.backupError = new Error(`boom ${PASSWORD} not-real-not-real-not-real AGE-SECRET-KEY-1ABCDEFGHIJKLMNOP`);
    await h.tick();
    const everything = [readFileSync(h.config.statusFile, "utf8"), readFileSync(join(exportDir, "backup-status.json"), "utf8"), JSON.stringify(h.logs)].join("\n");
    for (const secret of [PASSWORD, "not-real-not-real-not-real", "AGE-SECRET-KEY-1ABCDEFGHIJKLMNOP"]) expect(everything).not.toContain(secret);
  });

  it("konfig-feil i kjernen stopper FØR noe kjører: manglende mottaker/passord og docker uten compose-fil (identitetsfil hører til verifiseringssteget og stopper ikke backupen)", async () => {
    const run = (flags, env) => runTick(loadScheduleConfig({ out: tempDir(), ...flags }, env), buildDefaultDeps(loadScheduleConfig({ out: tempDir(), ...flags }, env), env), env);
    await expect(run({ mode: "direct" }, { JARVIS_DB_ADMIN_PASSWORD: PASSWORD })).rejects.toThrow(/JARVIS_BACKUP_AGE_RECIPIENT/);
    await expect(run({ mode: "direct" }, { JARVIS_BACKUP_AGE_RECIPIENT: "age-secret-key-1abc", JARVIS_DB_ADMIN_PASSWORD: PASSWORD })).rejects.toThrow(/OFFENTLIG/);
    await expect(run({ mode: "direct" }, { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT })).rejects.toThrow(/JARVIS_DB_ADMIN_PASSWORD/);
    await expect(run({ mode: "docker" }, { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT, JARVIS_DB_ADMIN_PASSWORD: PASSWORD })).rejects.toThrow(/--compose-file/);
    expect(() => loadScheduleConfig({}, {})).toThrow(/--out/);
    expect(() => loadScheduleConfig({ out: "/x", roles: "backup,rm" }, {})).toThrow(/--roles/);
    expect(() => loadScheduleConfig({ out: "/x", databases: "jarvis;drop" }, {})).toThrow(/--databases/);
    expect(() => loadScheduleConfig({ out: "/x" }, { JARVIS_BACKUP_INTERVAL_HOURS: "0" })).toThrow(/JARVIS_BACKUP_INTERVAL_HOURS/);
    expect(() => loadScheduleConfig({ out: "/x" }, { JARVIS_BACKUP_INTERVAL_HOURS: "mange" })).not.toThrow(/mange/);
  });
});

describe("WP-C2 tick: off-site (falsk sink, ekte forhåndssjekk av settet)", () => {
  it("uten adapter er den AV: ingen sink-kall, status `not_configured`, eksport sier det ærlig", async () => {
    const exportDir = tempDir("wpc2-exp-");
    const h = harness({ flags: { "status-export-dir": exportDir } });
    await h.tick();
    expect(h.status().offsite).toMatchObject({ state: "not_configured", adapter: null, last_set: null });
    expect(h.exported().offsite).toMatchObject({ state: "not_configured", adapter: null });
  });

  it("nytt sett → pushes i SAMME tikk, kun age-filer (aldri manifest.json/SHA256SUMS); status ok; neste tikk gjør ingenting; ny kontroll etter en uke", async () => {
    const sink = fakeSink();
    const h = harness({ sink, flags: { roles: "backup,offsite" } });
    const r = await h.tick();
    expect(r.actions).toEqual(["backup", "offsite"]);
    expect(sink.state.pushes).toHaveLength(1);
    const pushed = sink.state.pushes[0];
    expect(pushed.files.map((f) => f.name).sort()).toEqual(["globals.sql.age", "infisical.dump.age", "jarvis.dump.age", "langfuse.dump.age", "manifest.json.age"]);
    expect(pushed.files.map((f) => f.name)).not.toContain("manifest.json");
    expect(h.status().offsite).toMatchObject({ state: "ok", adapter: "local", last_set: pushed.name, verification: "sha256", consecutive_failures: 0, last_success_at: T0.toISOString() });
    expect(h.hb).toEqual(["start", "success"]);

    h.advance(15 * 60_000);
    expect((await h.tick()).actions).toEqual([]);
    expect(sink.state.pushes).toHaveLength(1);

    // Kun off-site-rollen, en uke senere: periodisk ny kontroll (idempotent push + verifisering) selv uten nytt sett.
    const only = harness({ sink: fakeSink(), flags: { roles: "offsite" } });
    makeSet(only.out, hoursAgo(T0, 1));
    expect((await only.tick()).actions).toEqual(["offsite"]);
    only.advance(7 * D - 60_000);
    expect((await only.tick()).actions).toEqual(["offsite"]);
    expect(only.sink.state.pushes).toHaveLength(2);
  });

  it("off-site feiler: exit 5, /fail-ping, feilkode, backoff; backupen er likevel tatt; nytt forsøk etter backoff lykkes og nullstiller", async () => {
    const sink = fakeSink();
    sink.state.failWith = new OffsiteError("offsite_verify_failed", "off-site-kopien avviker fra det lokale settet: sjekksummen avviker: jarvis.dump.age");
    const h = harness({ sink, flags: { roles: "backup,offsite", "status-export-dir": tempDir("wpc2-exp-") } });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OFFSITE_FAILED, failed: ["offsite"], actions: ["backup", "offsite"] });
    expect(h.hb).toEqual(["start", "fail"]);
    expect(h.backupCalls).toBe(1);
    expect(h.status().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_verify_failed", consecutive_failures: 1, retry_after: new Date(T0.getTime() + 30 * 60_000).toISOString() });
    expect(h.exported().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_verify_failed" });

    h.advance(10 * 60_000);
    expect((await h.tick()).actions).toEqual([]); // backoff
    sink.state.failWith = null;
    h.advance(21 * 60_000);
    const ok = await h.tick();
    expect(ok).toMatchObject({ exitCode: EXIT.OK, actions: ["offsite"] });
    expect(h.status().offsite).toMatchObject({ state: "ok", consecutive_failures: 0, retry_after: null, last_error_code: null });
  });

  it("et sett med en klartekst-fil sendes ALDRI: ineligible → exit 5, sink.push er ikke kalt", async () => {
    const sink = fakeSink();
    const h = harness({ sink, flags: { roles: "offsite" } });
    const set = makeSet(h.out, hoursAgo(T0, 1));
    writeFileSync(join(set.dir, "jarvis.dump"), "PGDMP...");
    const r = await h.tick();
    expect(r.exitCode).toBe(EXIT.OFFSITE_FAILED);
    expect(sink.state.pushes).toEqual([]);
    expect(h.status().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_ineligible" });
  });

  it("etterfyller eldre sett som mangler (nyeste først, maks 3 per tikk); en feil på et ELDRE sett er en advarsel, ikke en feilet off-site", async () => {
    const sink = fakeSink({ remote: ["jarvis-backup-20261004T020000Z"] });
    const h = harness({ sink, flags: { roles: "offsite" } });
    for (const d of [5, 4, 3, 2, 1]) makeSet(h.out, new Date(T0.getTime() - d * D));
    const r = await h.tick();
    expect(r.exitCode).toBe(EXIT.OK);
    expect(sink.state.pushes.map((p) => p.name.slice(14, 22))).toEqual(["20261008", "20261007", "20261006"]);
    expect(sink.state.remote.has("jarvis-backup-20261004T020000Z")).toBe(true);

    const broken = fakeSink({ remote: ["jarvis-backup-20261004T020000Z"] });
    const h2 = harness({ sink: broken, flags: { roles: "offsite" } });
    for (const d of [3, 2, 1]) makeSet(h2.out, new Date(T0.getTime() - d * D));
    writeFileSync(join(h2.out, "jarvis-backup-20261006T020000Z", "plantet.txt"), "x"); // det midterste settet er ineligible
    const r2 = await h2.tick();
    expect(r2.exitCode).toBe(EXIT.OK);
    expect(h2.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "offsite_backfill_failed", code: "offsite_ineligible" }));
    expect(h2.status().offsite.state).toBe("ok");
  });

  it("feiler oversikten (list) sendes det nyeste settet likevel; feiler pushen, er DEN feilen som rapporteres", async () => {
    const sink = fakeSink();
    sink.state.listFails = true;
    const h = harness({ sink, flags: { roles: "offsite" } });
    makeSet(h.out, hoursAgo(T0, 1));
    expect((await h.tick()).exitCode).toBe(EXIT.OK);
    expect(sink.state.pushes).toHaveLength(1);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "offsite_list_failed" }));
  });

  it("off-site-rollen uten sett å sende: ingenting skjer (ikke en feil)", async () => {
    const h = harness({ sink: fakeSink(), flags: { roles: "offsite" } });
    expect((await h.tick()).outcome).toBe("nothing_due");
  });
});

describe("WP-C2 tick: restore-verifisering (scratch, uten å røre produksjon)", () => {
  it("uten identitet (privatnøkkelen er offline på NAS) kjører den ikke - status `not_configured`, ingen verify-kall", async () => {
    const h = harness();
    makeSet(h.out, hoursAgo(T0, 1));
    await h.tick();
    expect(h.verifyCalls).toEqual([]);
    expect(h.status().restore_verify.state).toBe("not_configured");
  });

  it("med identitet: aldri verifisert = forfalt, kjører mot nyeste sett, registrerer tid/tabeller/rader, skriver kvittering (0600), og er ukentlig", async () => {
    const h = harness({ identity: true });
    const set = makeSet(h.out, hoursAgo(T0, 1));
    expect(h.status().restore_verify.state).toBe("not_configured"); // før første tikk finnes ingen status
    const r = await h.tick();
    expect(r.actions).toEqual(["verify"]);
    expect(h.verifyCalls).toEqual([{ setDir: set.dir, existedAtCall: true, identityFile: h.identityFile }]);
    expect(h.status().restore_verify).toMatchObject({ state: "ok", last_set: set.name, tables: 15, rows: 347, source: "local", reported_by: "local", consecutive_failures: 0, last_success_at: T0.toISOString() });
    expect(h.hb).toEqual(["start", "success"]);
    const report = join(h.config.stateDir, "restore-verify-report.json");
    expect(statSync(report).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ ok: true, set: set.name, tables: 15, rows: 347, source: "local" });

    h.advance(6 * D);
    expect((await h.tick()).actions).toEqual(["backup"]); // backup forfalt, verify ikke ennå
    h.advance(D + 60_000);
    expect((await h.tick()).actions).toContain("verify");
  });

  it("feilet verifisering: exit 4, /fail-ping, kode fra rapporten (integritet/avvik/annet), backoff på minst 6 t; kvittering sier ok:false", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 1));
    h.verifyResult = { exitCode: 2, report: { ok: false, stage: "integrity", databases: [] } };
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, failed: ["verify"] });
    expect(h.hb).toEqual(["start", "fail"]);
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_integrity", consecutive_failures: 1, retry_after: new Date(T0.getTime() + 6 * H).toISOString() });
    expect(JSON.parse(readFileSync(join(h.config.stateDir, "restore-verify-report.json"), "utf8"))).toMatchObject({ ok: false, error_code: "verify_integrity" });

    h.advance(H);
    expect((await h.tick()).actions).toEqual([]);
    h.verifyResult = { exitCode: 2, report: { ok: false, stage: "complete", databases: [{ database: "jarvis", ok: false, tables_restored: 3, total_rows_expected: 9 }] } };
    h.advance(6 * H);
    await h.tick();
    expect(h.status().restore_verify).toMatchObject({ last_error_code: "verify_mismatch", consecutive_failures: 2, retry_after: new Date(h.now().getTime() + 12 * H).toISOString() });
  });

  it("vaktene i verifiseringen (manifest, scratch) gir egne feilkoder og en forklaring i den interne statusen; tekst fra andre trinn (kan sitere ubetrodd SQL) kommer aldri inn", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 1));
    h.verifyResult = { exitCode: 2, report: { ok: false, stage: "scratch_guard", error: "scratch-serveren er ikke en tom, kastbar instans: 3 database(r) utenfor systemdatabasene (f.eks. jarvis)", databases: [] } };
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, failed: ["verify"] });
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_config_invalid" });
    expect(h.status().restore_verify.last_error).toContain("scratch_guard");
    expect(h.status().restore_verify.last_error).toContain("ikke en tom, kastbar instans");

    h.verifyResult = { exitCode: 2, report: { ok: false, stage: "manifest", error: "manifest.json har ugyldig form: databases[0].tables har ugyldig tabellnavn eller radtall", databases: [] } };
    h.advance(7 * H);
    await h.tick();
    expect(h.status().restore_verify).toMatchObject({ last_error_code: "verify_integrity", consecutive_failures: 2 });
    expect(h.status().restore_verify.last_error).toContain("ugyldig tabellnavn");

    h.verifyResult = { exitCode: 2, report: { ok: false, stage: "restore", error: "pg_restore: ERROR: EVIL-SENTINEL (siterer SQL fra settet)", databases: [] } };
    h.advance(13 * H);
    await h.tick();
    expect(h.status().restore_verify).toMatchObject({ last_error_code: "verify_failed", consecutive_failures: 3 });
    expect(JSON.stringify(h.status())).not.toContain("EVIL-SENTINEL");
  });

  it("en rapport med ok:true men exit-kode ≠ 0 (eller omvendt) regnes IKKE som verifisert (aldri stol på ett signal alene)", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 1));
    h.verifyResult = { exitCode: 1, report: { ok: true, stage: "complete", databases: [] } };
    expect((await h.tick()).exitCode).toBe(EXIT.VERIFY_FAILED);
    expect(h.status().restore_verify.state).toBe("failed");
  });

  it("verify-kallet kaster (tidsavbrudd/ingen rapport): feilkoden bevares", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 1));
    await h.tick({ verify: async () => { throw new ScheduleError("verify_timeout", "for lang tid"); } });
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_timeout" });
  });

  it("kilde = off-site: henter nyeste sett fra fjernmålet til en midlertidig mappe, dekrypterer manifestet, verifiserer, og RYDDER mappen etterpå", async () => {
    const sink = fakeSink({ remote: ["jarvis-backup-20261001T020000Z", "jarvis-backup-20261008T020000Z"] });
    // Konfig-parsing krever at en adapter er satt når kilden er off-site; selve sinken injiseres.
    const h = harness({ identity: true, sink, env: { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis" }, flags: { roles: "verify", "verify-source": "offsite" } });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, actions: ["verify"] });
    expect(sink.state.fetches).toEqual(["jarvis-backup-20261008T020000Z"]);
    expect(h.verifyCalls).toHaveLength(1);
    expect(h.verifyCalls[0].setDir).toContain(".verify-tmp-");
    expect(h.verifyCalls[0].existedAtCall).toBe(true);
    expect(readdirSync(h.out).filter((n) => n.startsWith(".verify-tmp-"))).toEqual([]);
    expect(h.status().restore_verify).toMatchObject({ state: "ok", source: "offsite", last_set: "jarvis-backup-20261008T020000Z", fetch_duration_s: 0 });
  });

  it("review runde 2 L2: henting fra off-site får et tak = 80 % av ledig plass der arbeidsmappen ligger; kan ledig plass ikke leses (feil/ugyldig), gjelder et absolutt tak", async () => {
    const run = async (freeBytes) => {
      const sink = fakeSink({ remote: ["jarvis-backup-20261008T020000Z"] });
      const h = harness({ identity: true, sink, env: { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis" }, flags: { roles: "verify", "verify-source": "offsite" } });
      await h.tick({ freeBytes });
      return sink.state.fetchOptions;
    };
    expect(await run(async () => 10_000)).toEqual([{ maxBytes: 8000 }]);
    expect(await run(async () => 0)).toEqual([{ maxBytes: 0 }]); // full disk: ingenting kan hentes (fail-closed)
    for (const unreadable of [async () => { throw new Error("statfs: ikke støttet"); }, async () => Number.NaN, async () => -5, async () => "mye"]) {
      expect(await run(unreadable)).toEqual([{ maxBytes: FETCH_FALLBACK_MAX_BYTES }]);
    }
    // standard-implementasjonen leser ekte ledig plass (statfs) på filsystemet der stien ligger
    const real = await harness().deps().freeBytes(tempDir());
    expect(Number.isFinite(real) && real > 0).toBe(true);
  });

  it("en ekstern verifiserers kvittering (PC med privat nøkkel) flettes inn på NAS-en og vises som `external_verifier`", async () => {
    const h = harness();
    makeSet(h.out, hoursAgo(T0, 1));
    writeFileSync(join(h.config.stateDir, "restore-verify-report.json"), JSON.stringify({
      schema: 1, finished_at: new Date(T0.getTime() - D).toISOString(), ok: true, set: "jarvis-backup-20261008T020000Z", duration_s: 212, fetch_duration_s: 41, tables: 358, rows: 10346, source: "offsite"
    }));
    await h.tick();
    expect(h.status().restore_verify).toMatchObject({ state: "ok", reported_by: "external_verifier", duration_s: 212, fetch_duration_s: 41, tables: 358, rows: 10346, source: "offsite" });
    expect(h.verifyCalls).toEqual([]); // NAS-en verifiserer ikke selv
  });
});

describe("WP-C2 tick: valgfrie delsystemer med ugyldig konfig stopper ALDRI selve backupen (men feiler høylytt)", () => {
  it("ugyldig off-site-konfig (to adaptere): backupen tas likevel, off-site rapporteres som feilet (exit 5, /fail), feilen står i hele backoff-vinduet", async () => {
    const exportDir = tempDir("wpc2-exp-");
    const h = harness({ flags: { "status-export-dir": exportDir }, env: { JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE: "b2:x", JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/x" } });
    expect(h.config.offsite).toBeNull();
    expect(h.config.offsiteError).toContain("kun ÉN off-site-adapter");
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OFFSITE_FAILED, outcome: "failed", actions: ["backup", "offsite"], failed: ["offsite"] });
    expect(h.backupCalls).toBe(1); // backupen ble tatt
    expect(listCompleteSets(h.out)).toHaveLength(1);
    expect(h.hb).toEqual(["start", "fail"]);
    expect(h.status().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_config_invalid", consecutive_failures: 1 });
    expect(h.exported().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_config_invalid" });
    // innenfor backoff: ikke nytt forsøk, og tilstanden er fortsatt «feilet» (ikke tilbakestilt til «ikke satt opp»)
    h.advance(10 * 60_000);
    expect((await h.tick()).actions).toEqual([]);
    expect(h.status().offsite.state).toBe("failed");
    expect(h.exported().offsite.state).toBe("failed");
  });

  it("ugyldig restore-verifiserings-konfig (env): backupen tas likevel, verify rapporteres som feilet (exit 4, kode verify_config_invalid)", async () => {
    const h = harness({ env: { JARVIS_BACKUP_VERIFY_INTERVAL_DAYS: "mange" } });
    expect(h.config.verifyError).toContain("JARVIS_BACKUP_VERIFY_INTERVAL_DAYS");
    expect(h.config.verifyError).not.toContain("mange"); // siterer aldri verdien
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, actions: ["backup", "verify"], failed: ["verify"] });
    expect(h.backupCalls).toBe(1);
    expect(h.verifyCalls).toEqual([]);
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_config_invalid" });
  });

  it("identitetsfil som ikke finnes, scratch uten passord og kilde off-site uten adapter er verify_config_invalid - ikke et hardt stopp av backupen", async () => {
    const missing = harness({ env: { JARVIS_BACKUP_VERIFY_IDENTITY_FILE: "/finnes/ikke/identity.txt" } });
    expect((await missing.tick()).exitCode).toBe(EXIT.VERIFY_FAILED);
    expect(missing.backupCalls).toBe(1);
    expect(missing.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_config_invalid" });
    expect(missing.status().restore_verify.last_error).toContain("IDENTITY_FILE");

    const noPw = harness({ identity: true, env: { JARVIS_BACKUP_VERIFY_SCRATCH_HOST: "127.0.0.1", JARVIS_SCRATCH_DB_PASSWORD: "" } });
    makeSet(noPw.out, hoursAgo(T0, 1));
    expect((await noPw.tick()).exitCode).toBe(EXIT.VERIFY_FAILED);
    expect(noPw.status().restore_verify.last_error).toContain("JARVIS_SCRATCH_DB_PASSWORD");

    const noAdapter = harness({ identity: true, flags: { "verify-source": "offsite" } });
    expect(noAdapter.config.verifyError).toContain("krever en off-site-adapter");
    makeSet(noAdapter.out, hoursAgo(T0, 1));
    expect((await noAdapter.tick()).failed).toContain("verify");
    expect(noAdapter.verifyCalls).toEqual([]);
  });

  it("review F2: en varig, direkte scratch-server kan ikke kombineres med kilde off-site (settet fra fjernmålet er ubetrodd) - verify_config_invalid, backupen tas likevel", async () => {
    const env = { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis", JARVIS_BACKUP_VERIFY_SCRATCH_HOST: "127.0.0.1", JARVIS_SCRATCH_DB_PASSWORD: "scratch-pw-123" };
    const h = harness({ identity: true, sink: fakeSink(), env, flags: { "verify-source": "offsite" } });
    expect(h.config.verifyError).toContain("kan ikke kombineres med kilde off-site");
    expect(h.config.verifyError).not.toContain("scratch-pw-123");
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, failed: ["verify"] });
    expect(r.actions).toEqual(["backup", "offsite", "verify"]);
    expect(h.verifyCalls).toEqual([]); // verifiseringen ble aldri startet
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_config_invalid" });
    expect(h.status().restore_verify.last_error).toContain("engangs-container");

    // samme forbud via miljøvariabelen, og kun når verify-rollen er på og kilden faktisk er off-site
    const viaEnv = (flags, extra = {}) => loadScheduleConfig({ out: tempDir(), ...flags }, { ...env, ...extra });
    expect(viaEnv({}, { JARVIS_BACKUP_VERIFY_SOURCE: "offsite" }).verifyError).toContain("kan ikke kombineres");
    expect(viaEnv({ roles: "backup,offsite", "verify-source": "offsite" }).verifyError).toBeNull();
    expect(viaEnv({ "verify-source": "local" }).verifyError).toBeNull();
    expect(viaEnv({}, { JARVIS_BACKUP_VERIFY_SCRATCH_HOST: "" }).verifyError).toBeNull();
    expect(viaEnv({ "verify-source": "offsite" }, { JARVIS_BACKUP_VERIFY_SCRATCH_HOST: "" }).verifyError).toBeNull(); // engangs-containeren (standard) er tillatt med off-site
  });

  it("review F9: eksportmappen må være en EGEN mappe - lik, inni eller rundt backup-/state-mappen (også via symlenke) er en konfig-feil før noe kjører", () => {
    const base = tempDir();
    const out = join(base, "backups");
    mkdirSync(out);
    const state = join(base, "state");
    mkdirSync(state);
    const load = (exportDir, extra = {}, env = {}) => loadScheduleConfig({ out, "status-export-dir": exportDir, ...extra }, env);
    // likt og nøstet, i begge retninger
    for (const bad of [out, `${out}/`, join(out, "."), join(out, "status"), join(out, "a", "b"), base, dirname(base), "/"]) {
      expect(() => load(bad), bad).toThrow(ConfigError);
      expect(() => load(bad), bad).toThrow(/EGEN mappe/);
    }
    // state-mappen er ikke backup-mappen: samme regler mot den
    for (const bad of [state, join(state, "pub")]) expect(() => load(bad, { "state-dir": state }), bad).toThrow(/state-mappen/);
    expect(() => load(join(state, "pub"), {}, { JARVIS_BACKUP_STATE_DIR: state })).toThrow(/EGEN mappe/);
    // miljøvariabelen er underlagt samme regel
    expect(() => loadScheduleConfig({ out }, { JARVIS_BACKUP_STATUS_EXPORT_DIR: out })).toThrow(/EGEN mappe/);
    // en symlenke til backup-mappen er fortsatt backup-mappen
    const alias = join(base, "alias");
    symlinkSync(out, alias);
    expect(() => load(alias)).toThrow(/EGEN mappe/);
    expect(() => load(join(alias, "pub"))).toThrow(/EGEN mappe/);
    // en egen søsken-mappe (også en som ikke finnes ennå) er helt greit, og uten eksport er det ingen sjekk
    expect(load(join(base, "pub")).exportDir).toBe(join(base, "pub"));
    expect(load(join(base, "sub", "dypere", "pub")).exportDir).toBe(join(base, "sub", "dypere", "pub"));
    expect(load(join(base, "backups-status")).exportDir).toBe(join(base, "backups-status")); // felles prefiks er ikke nesting
    expect(loadScheduleConfig({ out }, {}).exportDir).toBeNull();
  });

  it("kjernekonfig er fortsatt streng: ugyldig intervall/roller/mappe stopper tikket FØR noe kjører (exit 1)", () => {
    expect(() => loadScheduleConfig({ out: tempDir() }, { JARVIS_BACKUP_INTERVAL_HOURS: "0" })).toThrow(ConfigError);
    expect(() => loadScheduleConfig({ out: tempDir(), roles: "backup,rm" }, {})).toThrow(ConfigError);
    expect(() => loadScheduleConfig({}, {})).toThrow(ConfigError);
  });
});

describe("WP-C2 tick: klokkeavvik - fremtidsdaterte sett og tidsstempler kan ikke lamme eller overbelaste backupen", () => {
  it("et sett datert i fremtiden er ikke «nyeste»: ny backup tas (ikke blokkert i årevis), og fremtidssettet logges som advarsel - uten å utløse backup hvert tikk", async () => {
    const h = harness();
    const future = makeSet(h.out, new Date(T0.getTime() + 3 * D));
    expect(findFutureSets(h.out, T0.getTime())).toEqual([future.name]);
    expect(listCompleteSets(h.out, { nowMs: T0.getTime() })).toEqual([]);
    expect(listCompleteSets(h.out)).toHaveLength(1);
    const first = await h.tick();
    expect(first.actions).toEqual(["backup"]);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "set_dated_in_future", set: future.name }));
    h.advance(15 * 60_000);
    const second = await h.tick();
    expect(second.actions).toEqual([]); // det nye (riktig daterte) settet er ferskt - fremtidssettet utløser ikke noe mer
    expect(h.backupCalls).toBe(1);
    expect(h.status().backup.last_set).not.toBe(future.name);
  });

  it("beslutningen er også robust alene: et fremtidsdatert nyeste sett er aldri «fersk»", () => {
    const status = emptyStatus();
    const nowMs = T0.getTime();
    expect(backupDecision({ roleEnabled: true, force: false, newestMs: nowMs + 3 * D, status, nowMs, intervalMs: D })).toEqual({ due: true, reason: "newest_set_dated_in_future" });
    expect(backupDecision({ roleEnabled: true, force: false, newestMs: nowMs + 60_000, status, nowMs, intervalMs: D })).toEqual({ due: false, reason: "fresh" }); // 1 min jitter tåles
  });

  it("tidsstempler i statusfilen som ligger i fremtiden forkastes (en rapport om «verifisert i 2030» holder ikke en fornyelse borte)", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 1));
    const st = emptyStatus();
    Object.assign(st.restore_verify, { state: "ok", last_success_at: "2030-01-01T00:00:00.000Z", last_attempt_at: "2030-01-01T00:00:00.000Z" });
    Object.assign(st.backup, { retry_after: "2031-01-01T00:00:00.000Z" });
    writeFileSync(h.config.statusFile, JSON.stringify(st));
    const r = await h.tick();
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "status_timestamps_in_future_dropped", fields: expect.arrayContaining(["restore_verify.last_success_at", "backup.retry_after"]) }));
    expect(r.actions).toEqual(["verify"]); // ikke lenger «fersk»: verifiseringen kjører
    expect(h.status().restore_verify.last_success_at).toBe(T0.toISOString());

    const status = emptyStatus();
    status.offsite.last_success_at = "2026-10-09T02:03:00.000Z"; // 3 min frem: innenfor jitter, beholdes
    expect(dropFutureTimestamps(status, T0.getTime())).toEqual([]);
    status.offsite.last_success_at = "2026-10-09T02:30:00.000Z";
    expect(dropFutureTimestamps(status, T0.getTime())).toEqual(["offsite.last_success_at"]);
    expect(status.offsite.last_success_at).toBeNull();
  });
});

describe("WP-C2 tick (review F4): vaktbikkja og hengt kjede - ETT tikk holder aldri låsen utover budsjettet, og en hengt lås varsles", () => {
  const never = () => new Promise(() => undefined);
  /** Samme tikk, men med et lite budsjett slik at vaktbikkja slår til i løpet av millisekunder. */
  const tiny = (h, ms = 150) => ({ ...h.config, tickBudgetMs: ms });

  it("off-site som henger for alltid: vaktbikkja gir opp, offsite_timeout i statusen, /fail, exit 5, og låsen er sluppet - neste tikk går som normalt", async () => {
    const sink = fakeSink();
    let resume;
    sink.push = () => new Promise((resolve) => { resume = () => resolve({ verification: "sha256", files: 5, bytes: 1 }); });
    const h = harness({ sink, flags: { roles: "backup,offsite", "status-export-dir": tempDir("wpc2-exp-") } });
    const t0 = Date.now();
    const r = await runTick(tiny(h), h.deps(), h.env);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r).toMatchObject({ exitCode: EXIT.OFFSITE_FAILED, outcome: "failed", failed: ["offsite"], actions: ["backup", "offsite"] });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "error", event: "tick_watchdog_fired", stage: "offsite" }));
    expect(h.hb).toEqual(["start", "fail"]);
    expect(existsSync(h.config.lockFile)).toBe(false); // låsen er sluppet: ingen skal vente på det hengte tikket
    expect(h.status().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_timeout", consecutive_failures: 1 });
    expect(h.status().backup).toMatchObject({ consecutive_failures: 0 }); // backupen i samme tikk lyktes og står
    expect(h.exported().offsite).toMatchObject({ state: "failed", last_error_code: "offsite_timeout" });

    // Det hengte tikket våkner senere: det skal IKKE kunne skrive status, kjøre verify, pinge eller slette noe.
    const before = readFileSync(h.config.statusFile, "utf8");
    const hbBefore = [...h.hb];
    resume();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readFileSync(h.config.statusFile, "utf8")).toBe(before);
    expect(h.hb).toEqual(hbBefore);

    // neste tikk (etter backoff) tar over uten å bli blokkert
    sink.push = async (prepared) => { sink.state.pushes.push(prepared); sink.state.remote.add(prepared.name); return { verification: "sha256", files: 5, bytes: 1 }; };
    h.advance(31 * 60_000);
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK, actions: ["offsite"] });
  });

  it("backup som henger: backup_timeout, exit 2, /fail; retensjon kjører ikke; ingen halv suksess i statusen", async () => {
    const h = harness();
    for (const d of [40, 35]) makeSet(h.out, new Date(T0.getTime() - d * D)); // gamle sett som retensjonen ville fjernet
    const r = await runTick(tiny(h), h.deps({ backup: never }), h.env);
    expect(r).toMatchObject({ exitCode: EXIT.BACKUP_FAILED, outcome: "failed", failed: ["backup"], actions: ["backup"] });
    expect(h.status().backup).toMatchObject({ consecutive_failures: 1, last_error_code: "backup_timeout" });
    expect(h.hb).toEqual(["start", "fail"]);
    expect(existsSync(h.config.lockFile)).toBe(false);
    expect(listCompleteSets(h.out)).toHaveLength(2);
  });

  it("verify som henger: verify_timeout, exit 4; steg etter det hengte kjører ikke; en hengt heartbeat-start (utenfor steg) gir exit 1 uten å lyve om hvilket steg", async () => {
    const h = harness({ identity: true });
    makeSet(h.out, hoursAgo(T0, 1));
    const r = await runTick(tiny(h), h.deps({ verify: never }), h.env);
    expect(r).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, outcome: "failed", failed: ["verify"] });
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_timeout" });

    const g = harness();
    const hung = { configured: true, start: never, success: async () => ({ ok: true }), fail: async () => { g.hb.push("fail"); return { ok: true }; }, last: () => ({ last_ping_at: null, last_ping_kind: null, last_ping_ok: null, last_error_code: null }) };
    const r2 = await runTick(tiny(g), g.deps({ heartbeat: hung }), g.env);
    expect(r2).toMatchObject({ exitCode: EXIT.USAGE, outcome: "failed", failed: ["tick"] });
    expect(g.backupCalls).toBe(0);
    expect(existsSync(g.config.lockFile)).toBe(false);
  });

  it("et tikk innenfor budsjettet påvirkes ikke (vaktbikkja er bare et tak)", async () => {
    const h = harness();
    const r = await runTick({ ...h.config, tickBudgetMs: 60_000 }, h.deps(), h.env);
    expect(r).toMatchObject({ exitCode: EXIT.OK, outcome: "ok" });
    expect(h.logs.filter((l) => l.event === "tick_watchdog_fired")).toEqual([]);
  });

  it("tikk-budsjettet i konfigen er summen av de påslåtte stegenes frister + slark", () => {
    const cfg = (flags, env = {}) => loadScheduleConfig({ out: tempDir(), ...flags }, env).tickBudgetMs / 60_000;
    expect(cfg({})).toBe(240 + 120 + 15); // backup + verify (off-site ikke satt opp)
    expect(cfg({ roles: "backup" })).toBe(240 + 15);
    expect(cfg({ roles: "verify" })).toBe(120 + 15);
    expect(cfg({}, { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/x", JARVIS_BACKUP_OFFSITE_TIMEOUT_MINUTES: "30", JARVIS_BACKUP_MAX_RUN_MINUTES: "60", JARVIS_BACKUP_VERIFY_TIMEOUT_MINUTES: "10" })).toBe(60 + 2 * 30 + 10 + 15);
  });

  it("en lås som har vært holdt lenger enn 2 × intervallet (og tikk-budsjettet) er en HENGT kjede: høylytt feil + exit 3, men aldri noe handling uten låsen", async () => {
    const h = harness();
    const holder = (startedMsAgo) => writeFileSync(h.config.lockFile, `${JSON.stringify({ token: "annen", pid: process.pid, host: hostname(), started_at: new Date(T0.getTime() - startedMsAgo).toISOString() })}\n`);
    holder(3 * D);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OVERDUE, outcome: "lock_held_too_long", actions: [] });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "error", event: "lock_held_too_long", holder_pid: process.pid, held_hours: 72, limit_hours: 48 }));
    expect(h.backupCalls).toBe(0);
    expect(existsSync(h.config.statusFile)).toBe(false);
    expect(existsSync(h.config.lockFile)).toBe(true); // den andres lås røres ikke

    // innenfor 2 × intervall er det et vanlig, stille hopp over (et langt, men legitimt tikk)
    holder(47 * H);
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK, outcome: "skipped_lock_held" });
    // ukjent starttid: kan ikke vurderes, så stille hopp over (alder på hjerteslaget avgjør foreldelse som før)
    writeFileSync(h.config.lockFile, `${JSON.stringify({ token: "annen", pid: process.pid, host: hostname() })}\n`);
    expect(await h.tick()).toMatchObject({ exitCode: EXIT.OK, outcome: "skipped_lock_held" });
    // et langt intervall hever terskelen tilsvarende
    const long = harness({ env: { JARVIS_BACKUP_INTERVAL_HOURS: "168" } });
    writeFileSync(long.config.lockFile, `${JSON.stringify({ token: "annen", pid: process.pid, host: hostname(), started_at: new Date(T0.getTime() - 10 * D).toISOString() })}\n`);
    expect(await long.tick()).toMatchObject({ outcome: "skipped_lock_held" });
  });
});

describe("WP-C2 tick (review F7): retensjon beskytter siste verifiserte og off-site-bekreftede sett, pauser ved feil og har tak per tikk", () => {
  const mk = (days) => ({ name: `s${days}`, dir: `/x/s${days}`, createdMs: T0.getTime() - days * D });
  const names = (list) => list.map((x) => x.name);
  /** `n` daglige sett, det nyeste 2 t gammelt (ferskt nok til at backup ikke er forfalt). */
  const manySets = (h, n) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(makeSet(h.out, new Date(T0.getTime() - (2 / 24 + i) * D)));
    return out; // [0] = nyeste
  };
  const withStatus = (h, mutate) => {
    const st = emptyStatus();
    mutate(st);
    writeFileSync(h.config.statusFile, JSON.stringify(st));
  };

  it("setsToPrune: de N nyeste og de beskyttede beholdes; grensen er STRENGT eldre enn retainDays (mutant R8: ±1 dag/±1 ms)", () => {
    const sets = [50, 45, 40, 35, 31, 29, 10, 5, 1].map(mk);
    expect(names(setsToPrune(sets, 30, T0.getTime()))).toEqual(["s50", "s45", "s40", "s35", "s31"]);
    expect(names(setsToPrune(sets, 30, T0.getTime(), { keepNewest: 7 }))).toEqual(["s50", "s45"]);
    expect(names(setsToPrune(sets, 30, T0.getTime(), { protect: ["s45", "s31", null, "finnes-ikke"] }))).toEqual(["s50", "s40", "s35"]);
    expect(names(setsToPrune(sets, 30, T0.getTime(), { keepNewest: 0 }))).toEqual(["s50", "s45", "s40", "s35", "s31"]); // minst det nyeste, også med 0
    expect(setsToPrune(sets, 30, T0.getTime(), { keepNewest: 99 })).toEqual([]);
    // grensen: nøyaktig 30 døgn gammelt beholdes, 1 ms eldre fjernes; 1 døgn feil i hver retning
    const older = { name: "eldre", dir: "/x/eldre", createdMs: T0.getTime() - 30 * D - 1 };
    const exact = { name: "noyaktig", dir: "/x/noyaktig", createdMs: T0.getTime() - 30 * D };
    const newer = { name: "nyere", dir: "/x/nyere", createdMs: T0.getTime() - 29 * D };
    expect(names(setsToPrune([older, exact, newer, mk(0)], 30, T0.getTime()))).toEqual(["eldre"]);
    expect(names(setsToPrune([older, exact, newer, mk(0)], 31, T0.getTime()))).toEqual([]); // +1 døgn i retensjon: ingenting er gammelt nok
    expect(names(setsToPrune([older, exact, newer, mk(0)], 29, T0.getTime()))).toEqual(["eldre", "noyaktig"]); // -1 døgn: også det nøyaktige er gammelt nok
  });

  it("46 sett og off-site som har feilet 99 ganger: INGENTING slettes (pause `offsite_failing`) - tidligere gikk 16 sett, inkludert det siste verifiserte", async () => {
    const sink = fakeSink();
    const h = harness({ sink, flags: { roles: "backup,offsite" } });
    manySets(h, 46);
    withStatus(h, (st) => {
      Object.assign(st.offsite, { state: "failed", adapter: "local", consecutive_failures: 99, retry_after: new Date(T0.getTime() + 3 * H).toISOString(), last_error_code: "offsite_failed" });
    });
    const r = await h.tick();
    expect(r.actions).toEqual([]);
    expect(listCompleteSets(h.out)).toHaveLength(46);
    expect(h.status().retention).toMatchObject({ last_skipped_reason: "offsite_failing", last_pruned_count: 0 });
    expect(h.status().offsite).toMatchObject({ state: "failed", consecutive_failures: 99 });
  });

  it("restore-verifisering som har feilet: ingen sletting (pause `verify_failing`), også når feilen er meldt av en ekstern verifiserer", async () => {
    const h = harness({ identity: true });
    manySets(h, 46);
    withStatus(h, (st) => {
      Object.assign(st.restore_verify, { state: "failed", last_attempt_at: new Date(T0.getTime() - H).toISOString(), retry_after: new Date(T0.getTime() + 5 * H).toISOString(), last_error_code: "verify_mismatch", consecutive_failures: 2 });
    });
    await h.tick();
    expect(listCompleteSets(h.out)).toHaveLength(46);
    expect(h.status().retention.last_skipped_reason).toBe("verify_failing");
  });

  it("frisk kjede: siste verifiserte og siste off-site-bekreftede sett er beskyttet uansett alder, de 7 nyeste beholdes, og høyst 3 slettes per tikk (eldste først) med en advarsel", async () => {
    const h = harness();
    const sets = manySets(h, 46);
    const verified = sets[40]; // 40 døgn gammelt: utenfor retensjonen, men det siste beviset på at en restore virker
    const confirmed = sets[35];
    withStatus(h, (st) => {
      Object.assign(st.restore_verify, { state: "ok", last_attempt_at: new Date(T0.getTime() - D).toISOString(), last_success_at: new Date(T0.getTime() - D).toISOString(), last_success_set: verified.name, last_set: sets[0].name });
      Object.assign(st.offsite, { state: "ok", last_set: confirmed.name, last_success_at: new Date(T0.getTime() - D).toISOString() });
    });
    await h.tick();
    // kandidater: sett eldre enn 30 d (i = 30..45, 16 stk) minus de to beskyttede = 14; høyst 3 av dem, de eldste
    expect(listCompleteSets(h.out).map((x) => x.name)).not.toContain(sets[45].name);
    expect(listCompleteSets(h.out)).toHaveLength(43);
    expect(h.status().retention).toMatchObject({ last_pruned_count: 3, last_skipped_reason: null });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "retention_prune_capped", candidates: 14, pruned_now: 3, cap: 3 }));
    // flere tikk: resten (14 totalt) går gradvis, de to beskyttede og alt innenfor retensjonen står
    for (let i = 0; i < 6; i++) {
      h.advance(15 * 60_000);
      await h.tick();
    }
    const left = new Set(listCompleteSets(h.out).map((x) => x.name));
    expect(left.size).toBe(46 - 14);
    expect(left.has(verified.name) && left.has(confirmed.name)).toBe(true);
    for (let i = 0; i < 30; i++) expect(left.has(sets[i].name), `sett ${i} d`).toBe(true);
    for (const i of [30, 31, 32, 33, 34, 36, 37, 38, 39, 41, 42, 43, 44, 45]) expect(left.has(sets[i].name), `sett ${i} d`).toBe(false);
  });

  it("retensjonsdøgn satt til 1 beholder likevel de 7 nyeste (en feilkonfigurasjon eller klokkefeil tømmer ikke mappen)", async () => {
    const h = harness({ env: { JARVIS_BACKUP_RETAIN_DAYS: "1" } });
    ranBefore(h);
    const sets = manySets(h, 20);
    for (let i = 0; i < 8; i++) {
      await h.tick();
      h.advance(15 * 60_000);
    }
    const left = listCompleteSets(h.out).map((x) => x.name);
    expect(left).toEqual(sets.slice(0, 7).map((x) => x.name).reverse());
  });

  it("klokken hopper 20 døgn frem: retensjonen HOLDES i minst et døgn (ingen sletting) i stedet for å tømme mappen på 15 minutter; deretter gradvis", async () => {
    const h = harness();
    const sets = [];
    for (let i = 1; i <= 29; i++) sets.push(makeSet(h.out, new Date(T0.getTime() - i * D)));
    withStatus(h, (st) => {
      st.last_tick_at = T0.toISOString(); // forrige tikk, før hoppet
    });
    h.set(new Date(T0.getTime() + 20 * D));
    const first = await h.tick();
    expect(first.actions).toEqual(["backup"]); // nyeste sett er nå 21 d gammelt: backup tas
    expect(listCompleteSets(h.out)).toHaveLength(30);
    expect(h.status().retention).toMatchObject({ last_skipped_reason: "time_gap_hold", hold_until: new Date(T0.getTime() + 21 * D).toISOString() });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "tick_gap_retention_hold", gap_hours: 480, hold_hours: 24 }));
    h.advance(15 * 60_000);
    await h.tick();
    expect(listCompleteSets(h.out)).toHaveLength(30);
    h.advance(25 * H); // holdet har utløpt, og klokken har stått feil lenge nok til at det er den nye virkeligheten
    await h.tick();
    expect(h.status().retention.last_skipped_reason).toBeNull();
    expect(listCompleteSets(h.out).length).toBeLessThan(31); // pruning pågår igjen (høyst 3 per tikk), ikke alt på én gang
    expect(listCompleteSets(h.out).length).toBeGreaterThan(26);
    expect(sets.length).toBe(29);
  });

  it("en hold_until langt frem i tid (redigert/korrupt statusfil) forkastes: pruning blokkeres ikke for alltid", async () => {
    const h = harness();
    manySets(h, 40);
    withStatus(h, (st) => {
      st.retention.hold_until = "2099-01-01T00:00:00.000Z";
    });
    await h.tick();
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "status_timestamps_in_future_dropped", fields: expect.arrayContaining(["retention.hold_until"]) }));
    expect(h.status().retention.last_skipped_reason).toBeNull();
    expect(listCompleteSets(h.out).length).toBeLessThan(40);
  });

  it("mutant R7: uten backup-rollen (verifisering/off-site på en annen maskin eller en drill-mappe) slettes ALDRI sett, uansett alder", async () => {
    for (const flags of [{ roles: "verify" }, { roles: "offsite" }, { roles: "verify,offsite" }]) {
      const h = harness({ identity: true, sink: fakeSink(), flags });
      const old = [];
      for (const d of [90, 60, 45, 40]) old.push(makeSet(h.out, new Date(T0.getTime() - d * D)));
      manySets(h, 10);
      await h.tick();
      const left = new Set(listCompleteSets(h.out).map((x) => x.name));
      for (const o of old) expect(left.has(o.name), `${flags.roles}: ${o.name}`).toBe(true);
      expect(h.status().retention).toMatchObject({ last_pruned_at: null, last_pruned_count: 0 });
    }
    // motstykket: med backup-rollen slettes de gamle
    const h = harness();
    ranBefore(h);
    for (const d of [90, 60]) makeSet(h.out, new Date(T0.getTime() - d * D));
    manySets(h, 10);
    await h.tick();
    expect(listCompleteSets(h.out)).toHaveLength(10);
  });
});

describe("WP-C2 tick (review F8): «komplett sett» betyr at filene manifestet lister faktisk finnes - et hult sett undertrykker ikke neste backup", () => {
  const hollowCases = [
    ["en dump er slettet", (set) => rmSync(join(set.dir, "jarvis.dump.age")), /mangler: jarvis\.dump\.age/],
    ["globals er slettet", (set) => rmSync(join(set.dir, "globals.sql.age")), /mangler: globals\.sql\.age/],
    ["en dump er avkortet (størrelsen avviker fra manifestet)", (set) => writeFileSync(join(set.dir, "infisical.dump.age"), "kort"), /størrelsen avviker fra manifestet: infisical\.dump\.age/],
    ["en dump er tom", (set) => writeFileSync(join(set.dir, "langfuse.dump.age"), ""), /tom: langfuse\.dump\.age/],
    ["globals er tom", (set) => writeFileSync(join(set.dir, "globals.sql.age"), ""), /tom: globals\.sql\.age/],
    ["en dump er byttet ut med en katalog", (set) => { rmSync(join(set.dir, "jarvis.dump.age")); mkdirSync(join(set.dir, "jarvis.dump.age")); }, /ikke en vanlig fil: jarvis\.dump\.age/],
    ["en dump er byttet ut med en symlenke", (set) => { rmSync(join(set.dir, "jarvis.dump.age")); symlinkSync(join(set.dir, "infisical.dump.age"), join(set.dir, "jarvis.dump.age")); }, /ikke en vanlig fil: jarvis\.dump\.age/],
    ["manifestet lister en sti utenfor settet", (set) => { const m = JSON.parse(readFileSync(join(set.dir, "manifest.json"), "utf8")); m.databases[0].file = "../../etc/passwd.age"; writeFileSync(join(set.dir, "manifest.json"), JSON.stringify(m)); }, /ugyldig navn/],
    ["manifestet lister ingen databaser", (set) => { const m = JSON.parse(readFileSync(join(set.dir, "manifest.json"), "utf8")); m.databases = []; writeFileSync(join(set.dir, "manifest.json"), JSON.stringify(m)); }, /ingen databaser/]
  ];

  it("hvert hult sett er IKKE komplett (setFileProblems forklarer hvorfor) - et helt sett er det, også med ekstra filer (SHA256SUMS, manifest.json.age)", () => {
    for (const [what, damage, expected] of hollowCases) {
      const out = tempDir();
      const set = makeSet(out, hoursAgo(T0, 2));
      writeFileSync(join(set.dir, "manifest.json.age"), "ekstra");
      damage(set);
      const manifest = JSON.parse(readFileSync(join(set.dir, "manifest.json"), "utf8"));
      expect(setFileProblems(set.dir, manifest).join("; "), what).toMatch(expected);
      expect(listCompleteSets(out), what).toEqual([]);
      expect(findHollowSets(out).map((h) => h.name), what).toEqual([set.name]);
    }
    const out = tempDir();
    const whole = makeSet(out, hoursAgo(T0, 2));
    writeFileSync(join(whole.dir, "manifest.json.age"), "ekstra");
    expect(listCompleteSets(out).map((x) => x.name)).toEqual([whole.name]);
    expect(findHollowSets(out)).toEqual([]);
  });

  it("et HULT sett tatt for 2 t siden undertrykker ikke lenger neste backup: backup tas, det hule settet logges og røres ikke", async () => {
    const h = harness();
    const hollow = makeSet(h.out, hoursAgo(T0, 2));
    rmSync(join(hollow.dir, "jarvis.dump.age"));
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, actions: ["backup"], decisions: { backup: { due: true, reason: "no_backup_exists" } } });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "set_incomplete", set: hollow.name, problems: expect.stringContaining("mangler: jarvis.dump.age") }));
    expect(listCompleteSets(h.out).map((x) => x.name)).not.toContain(hollow.name);
    expect(existsSync(join(hollow.dir, "infisical.dump.age"))).toBe(true); // restene kan være det eneste som er igjen: aldri automatisk sletting
    expect(h.status().backup.last_set).not.toBe(hollow.name);
  });

  it("før F8: nyeste sett hult + 2 t gammelt ga `fresh` og null backup; nå vurderes backup-beslutningen fra det nyeste KOMPLETTE settet", async () => {
    const h = harness();
    makeSet(h.out, hoursAgo(T0, 30)); // komplett men gammelt
    const hollow = makeSet(h.out, hoursAgo(T0, 1));
    writeFileSync(join(hollow.dir, "globals.sql.age"), "");
    const r = await h.tick();
    expect(r.actions).toEqual(["backup"]);
    expect(r.decisions.backup).toMatchObject({ due: true, reason: "interval_elapsed" });
  });
});

describe("WP-C2 tick (review F11): kilde off-site verifiserer settet som hører til det lokale nyeste - ikke «siste navn» fra et mål andre kan skrive til", () => {
  const MIN = 60_000;
  /** PC-en med privatnøkkelen (kun verify-rollen) eller NAS-en (har lokale sett): `local` bestemmer om det finnes et lokalt komplett sett. */
  const setup = (remote, { local = true } = {}) => {
    const sink = fakeSink({ remote });
    const h = harness({ identity: true, sink, env: { JARVIS_BACKUP_OFFSITE_LOCAL_DIR: "/mnt/usb/jarvis" }, flags: { roles: "verify", "verify-source": "offsite" } });
    const set = local ? makeSet(h.out, hoursAgo(T0, 3)) : null;
    return { sink, h, set };
  };
  const stamp = (ms) => `jarvis-backup-${new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`;

  it("setNameMs: kun navn som er en ekte dato gir et tidspunkt (siffermønsteret alene slipper `99999999T999999Z` og måned 00 gjennom)", () => {
    expect(setNameMs("jarvis-backup-20261009T020000Z")).toBe(Date.UTC(2026, 9, 9, 2, 0, 0));
    expect(setNameMs("jarvis-backup-20240229T235959Z")).toBe(Date.UTC(2024, 1, 29, 23, 59, 59));
    for (const bad of ["jarvis-backup-99999999T999999Z", "jarvis-backup-20260000T000000Z", "jarvis-backup-20261301T000000Z", "jarvis-backup-20260100T000000Z", "jarvis-backup-20260229T000000Z",
      "jarvis-backup-20261009T250000Z", "jarvis-backup-20261009T006000Z", "jarvis-backup-20261009T000060Z", "jarvis-backup-20261009", "annet", "", undefined]) {
      expect(setNameMs(bad), String(bad)).toBeNull();
    }
  });

  it("plantede navn (langt frem, umulig dato, ugyldig måned) er aldri kandidater: settet som hører til det lokale nyeste hentes og verifiseres, og navnene nevnes som advarsel", async () => {
    const planted = ["jarvis-backup-20991231T235959Z", "jarvis-backup-99999999T999999Z", "jarvis-backup-20261340T000000Z", stamp(T0.getTime() + 20 * MIN)];
    const { sink, h, set } = setup(["jarvis-backup-20261001T020000Z", ...planted]);
    // fjernmålet har det lokale nyeste settet også
    sink.state.remote.add(set.name);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, actions: ["verify"] });
    expect(sink.state.fetches).toEqual([set.name]);
    expect(h.status().restore_verify).toMatchObject({ state: "ok", last_set: set.name, last_success_set: set.name, source: "offsite" });
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "offsite_set_name_implausible", count: 4 }));
  });

  it("et PLAUSIBELT, nyere navn rett etter det nyeste (alle 'ser' ekte ut) stjeler ikke verifiseringen: den feiler høylytt og ingenting hentes", async () => {
    const { sink, h, set } = setup([]);
    const planted = stamp(T0.getTime() - 1 * MIN); // etter det lokale nyeste (-3 t), før «nå»: lexikografisk SIST, men ikke vårt
    sink.state.remote.add(set.name);
    sink.state.remote.add(planted);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, failed: ["verify"] });
    expect(sink.state.fetches).toEqual([]);
    expect(h.verifyCalls).toEqual([]);
    expect(h.status().restore_verify).toMatchObject({ state: "failed", last_error_code: "verify_failed" });
    expect(h.status().restore_verify.last_error).toContain(`off-site-målet har nyere sett (${planted}) enn det nyeste lokale (${set.name})`);
    expect(readdirSync(h.out).filter((n) => n.startsWith(".verify-tmp-"))).toEqual([]);
  });

  it("det nyeste lokale settet finnes ikke off-site (kopien er etter): verifiseres IKKE et eldre fjernt sett i stedet - feil med årsaken", async () => {
    const { sink, h, set } = setup(["jarvis-backup-20261001T020000Z", "jarvis-backup-20261005T020000Z"]);
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, failed: ["verify"] });
    expect(sink.state.fetches).toEqual([]);
    expect(h.status().restore_verify.last_error).toContain(`det nyeste lokale settet (${set.name}) finnes ikke i off-site-målet`);
    expect(h.status().restore_verify.last_success_at).toBeNull();
  });

  it("uten lokale sett (PC-en): det nyeste PLAUSIBLE fjerne settet velges - fremtidsnavn hoppes over; bare implausible navn gir «ingen sett»", async () => {
    const a = setup(["jarvis-backup-20261001T020000Z", "jarvis-backup-20261008T020000Z", "jarvis-backup-20991231T235959Z", "jarvis-backup-99999999T999999Z"], { local: false });
    expect((await a.h.tick()).exitCode).toBe(EXIT.OK);
    expect(a.sink.state.fetches).toEqual(["jarvis-backup-20261008T020000Z"]);

    const b = setup(["jarvis-backup-20260000T000000Z", "jarvis-backup-20991231T235959Z", "jarvis-backup-99999999T999999Z"], { local: false });
    expect(await b.h.tick()).toMatchObject({ exitCode: EXIT.VERIFY_FAILED, failed: ["verify"] });
    expect(b.sink.state.fetches).toEqual([]);
    expect(b.h.status().restore_verify.last_error).toContain("ingen sett i off-site-målet å verifisere");

    const empty = setup([], { local: false });
    expect(await empty.h.tick()).toMatchObject({ exitCode: EXIT.VERIFY_FAILED });
    expect(empty.h.status().restore_verify.last_error).toContain("ingen sett i off-site-målet å verifisere");
  });

  it("et lokalt sett datert i FREMTIDEN er ikke «det lokale nyeste» (klokkeavvik): da gjelder PC-regelen", async () => {
    const { sink, h } = setup(["jarvis-backup-20261008T020000Z"], { local: false });
    makeSet(h.out, new Date(T0.getTime() + 3 * D));
    const r = await h.tick();
    expect(r.exitCode).toBe(EXIT.OK);
    expect(sink.state.fetches).toEqual(["jarvis-backup-20261008T020000Z"]);
  });
});

describe("WP-C2 tick (review F12): rester etter et tikk som døde midt i en off-site-henting ryddes under låsen", () => {
  const mk = (out, name, ageH, { kind = "dir" } = {}) => {
    const path = join(out, name);
    if (kind === "dir") {
      mkdirSync(path);
      writeFileSync(join(path, "jarvis-backup-20261001T000000Z"), "halv henting");
    } else if (kind === "file") {
      writeFileSync(path, "en fil");
    }
    const t = new Date(T0.getTime() - ageH * H);
    if (kind !== "symlink") utimesSync(path, t, t);
    return path;
  };

  it("foreldede .verify-tmp-* fjernes UAVHENGIG av rolle (PC-en har bare verify); ferske, filer, symlenker og andre navn røres ikke; --dry-run sletter ingenting", async () => {
    const h = harness({ flags: { roles: "verify" } });
    const old = mk(h.out, ".verify-tmp-abc123", 13);
    const fresh = mk(h.out, ".verify-tmp-fresh1", 1);
    const middle = mk(h.out, ".verify-tmp-mid001", 5); // eldre enn tikk-budsjettet (135 min), men yngre enn gulvet på 12 t
    const file = mk(h.out, ".verify-tmp-file01", 30, { kind: "file" });
    const outside = tempDir();
    writeFileSync(join(outside, "canary.txt"), "må overleve");
    const t = new Date(T0.getTime() - 30 * H);
    utimesSync(outside, t, t);
    symlinkSync(outside, join(h.out, ".verify-tmp-link01"));
    const other = mk(h.out, ".verify-tmp-toolong", 30);
    const other2 = mk(h.out, ".verify-tmpabc123", 30);
    expect(findStaleTempDirs(h.out, T0.getTime())).toEqual([old]);

    const dry = harness({ flags: { roles: "verify", "dry-run": true } });
    const dryOld = mk(dry.out, ".verify-tmp-abc123", 30);
    await dry.tick();
    expect(existsSync(dryOld)).toBe(true);

    await h.tick();
    expect(existsSync(old)).toBe(false);
    for (const keep of [fresh, middle, file, other, other2, join(h.out, ".verify-tmp-link01")]) expect(existsSync(keep), keep).toBe(true);
    expect(readFileSync(join(outside, "canary.txt"), "utf8")).toBe("må overleve");
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "stale_tmp_removed", entry: ".verify-tmp-abc123" }));
    expect(h.logs.filter((l) => l.event === "stale_tmp_removed")).toHaveLength(1);
  });

  it("terskelen er minst tikk-budsjettet: med en verifiseringsfrist på 24 t er en 20 t gammel arbeidsmappe fortsatt «kan være i bruk», en 26 t gammel er en rest", async () => {
    const h = harness({ identity: true, flags: { roles: "verify" }, env: { JARVIS_BACKUP_VERIFY_TIMEOUT_MINUTES: "1440" } });
    expect(h.config.tickBudgetMs).toBe(24 * H + 15 * 60_000); // kun verify-rollen: verifiseringsfristen + slark
    const young = mk(h.out, ".verify-tmp-young1", 20); // eldre enn 12 t, men innenfor budsjettet: kan tilhøre et tikk som fortsatt kjører
    const old = mk(h.out, ".verify-tmp-old001", 26); // eldre enn budsjettet: ingen levende tikk kan eie den
    makeSet(h.out, hoursAgo(T0, 1));
    await h.tick();
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it("off-site-steget rydder målets egne rester først: sink.cleanupStale kalles før pushen, resultatet logges, og en feil der stopper aldri kopien", async () => {
    const calls = [];
    const sink = { ...fakeSink(), cleanupStale: async () => { calls.push("cleanup"); return [".incoming-jarvis-backup-20260101T000000Z-0123abcd"]; } };
    const origPush = sink.push;
    sink.push = async (prepared) => { calls.push("push"); return origPush(prepared); };
    const h = harness({ sink, flags: { roles: "backup,offsite" } });
    const r = await h.tick();
    expect(r).toMatchObject({ exitCode: EXIT.OK, actions: ["backup", "offsite"] });
    expect(calls).toEqual(["cleanup", "push"]);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "offsite_stale_incoming_removed", count: 1 }));

    const failing = { ...fakeSink(), cleanupStale: async () => { throw new OffsiteError("offsite_failed", "disken svarer ikke"); } };
    const h2 = harness({ sink: failing, flags: { roles: "backup,offsite" } });
    const r2 = await h2.tick();
    expect(r2).toMatchObject({ exitCode: EXIT.OK, failed: [] });
    expect(failing.state.pushes).toHaveLength(1); // kopien ble tatt likevel
    expect(h2.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "offsite_cleanup_failed", code: "offsite_failed" }));
  });
});

describe("WP-C2 findOrphanSets / listCompleteSets", () => {
  it("komplett = gyldig manifest med dato; ufullstendige og korrupte listes ikke; ukjente navn ignoreres", () => {
    const out = tempDir();
    makeSet(out, hoursAgo(T0, 5));
    mkdirSync(join(out, "jarvis-backup-20261009T000000Z"));
    mkdirSync(join(out, "annet"));
    writeFileSync(join(out, "fil.txt"), "x");
    mkdirSync(join(out, "jarvis-backup-20250101T000000Z"));
    writeFileSync(join(out, "jarvis-backup-20250101T000000Z", "manifest.json"), "{kaputt");
    expect(listCompleteSets(out)).toHaveLength(1);
    expect(listCompleteSets(join(out, "finnes-ikke"))).toEqual([]);
  });
});

/**
 * Review runde 2 (M3/M4). Felles hjelpere: `n` daglige sett (det nyeste 2 t gammelt), en gammel TOM foreldreløs settkatalog og skriving av en (u)gyldig statusfil.
 */
const dailySets = (h, n) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push(makeSet(h.out, new Date(T0.getTime() - (2 / 24 + i) * D)));
  return out; // [0] = nyeste
};
const emptyOrphan = (h, name = "jarvis-backup-20260101T000000Z", ageH = 30) => {
  const dir = join(h.out, name);
  mkdirSync(dir);
  const t = new Date(T0.getTime() - ageH * H);
  utimesSync(dir, t, t);
  return dir;
};
const listNames = (h) => listCompleteSets(h.out).map((x) => x.name);

describe("WP-C2 review runde 2 M3: foreldreløs-rydding kjører ETTER alle pausene, med felles tak, og tar aldri beskyttede eller uverifiserbare kataloger", () => {
  it("kontroll: en gammel, TOM foreldreløs katalog ryddes når ingenting er pauset - og tikkresultatet sier det", async () => {
    const h = harness();
    ranBefore(h);
    dailySets(h, 10);
    const orphan = emptyOrphan(h);
    const r = await h.tick();
    expect(existsSync(orphan)).toBe(false);
    expect(r.retention).toEqual({ paused: null, pruned: 0, orphans_removed: 1 });
  });

  const pausedScenarios = [
    ["pipeline_stale (backup feiler, nyeste sett er gammelt)", async () => {
      const h = harness();
      ranBefore(h, (st) => { st.backup.retry_after = new Date(T0.getTime() + 3 * H).toISOString(); });
      for (const d of [6, 5, 4, 3]) makeSet(h.out, new Date(T0.getTime() - d * D));
      return { h, reason: "pipeline_stale" };
    }],
    ["status_unusable (første kjøring uten status)", async () => {
      const h = harness();
      dailySets(h, 10);
      return { h, reason: "status_unusable" };
    }],
    ["time_gap_hold", async () => {
      const h = harness();
      ranBefore(h, (st) => { st.retention.hold_until = new Date(T0.getTime() + 5 * H).toISOString(); });
      dailySets(h, 10);
      return { h, reason: "time_gap_hold" };
    }],
    ["offsite_failing", async () => {
      const h = harness({ sink: fakeSink(), flags: { roles: "backup,offsite" } });
      ranBefore(h, (st) => { Object.assign(st.offsite, { state: "failed", adapter: "local", consecutive_failures: 3, retry_after: new Date(T0.getTime() + 3 * H).toISOString(), last_error_code: "offsite_failed" }); });
      dailySets(h, 10);
      return { h, reason: "offsite_failing" };
    }],
    ["verify_failing", async () => {
      const h = harness({ identity: true });
      ranBefore(h, (st) => { Object.assign(st.restore_verify, { state: "failed", last_attempt_at: new Date(T0.getTime() - H).toISOString(), retry_after: new Date(T0.getTime() + 5 * H).toISOString(), last_error_code: "verify_mismatch", consecutive_failures: 2 }); });
      dailySets(h, 10);
      return { h, reason: "verify_failing" };
    }]
  ];

  for (const [name, build] of pausedScenarios) {
    it(`pause «${name}»: den gamle TOMME foreldreløse katalogen står (tidligere ble den rm -rf-et FØR pausene)`, async () => {
      const { h, reason } = await build();
      if (name.startsWith("pipeline_stale")) h.backupError = new ScheduleError("backup_failed", "nede");
      const orphan = emptyOrphan(h);
      const r = await h.tick();
      expect(r.retention).toMatchObject({ paused: reason, orphans_removed: 0, pruned: 0 });
      expect(existsSync(orphan), `${name}: foreldreløs katalog skulle stått`).toBe(true);
      expect(h.status().retention.last_skipped_reason).toBe(reason);
    });
  }

  it("beskyttede navn (siste verifiserte / siste off-site-bekreftede sett) fjernes aldri, selv om katalogen har mistet manifestet og er tom", async () => {
    const h = harness();
    dailySets(h, 10);
    const verified = emptyOrphan(h, "jarvis-backup-20260101T000000Z");
    const confirmed = emptyOrphan(h, "jarvis-backup-20260102T000000Z");
    const other = emptyOrphan(h, "jarvis-backup-20260103T000000Z");
    ranBefore(h, (st) => {
      st.restore_verify.last_success_set = "jarvis-backup-20260101T000000Z";
      st.offsite.last_set = "jarvis-backup-20260102T000000Z";
    });
    await h.tick();
    expect(existsSync(verified) && existsSync(confirmed)).toBe(true);
    expect(existsSync(other)).toBe(false);
    // direkte: `protect` som parameter (uten den er de to gjenværende tomme katalogene ryddbare)
    expect(findOrphanSets(h.out, T0.getTime(), 12 * H)).toHaveLength(2);
    expect(findOrphanSets(h.out, T0.getTime(), 12 * H, ["jarvis-backup-20260101T000000Z", "jarvis-backup-20260102T000000Z", null])).toEqual([]);
  });

  it("felles tak: høyst 3 slettinger per tikk TOTALT (sett først, så foreldreløse) - 5 tomme kataloger tar to tikk, og 2 sett + 5 kataloger gir 2 + 1", async () => {
    const only = harness();
    ranBefore(only);
    dailySets(only, 10);
    const dirs = [1, 2, 3, 4, 5].map((i) => emptyOrphan(only, `jarvis-backup-2026010${i}T000000Z`));
    expect((await only.tick()).retention).toMatchObject({ pruned: 0, orphans_removed: 3 });
    expect(dirs.filter((d) => existsSync(d))).toHaveLength(2);
    only.advance(15 * 60_000);
    expect((await only.tick()).retention).toMatchObject({ orphans_removed: 2 });
    expect(dirs.filter((d) => existsSync(d))).toHaveLength(0);

    const mixed = harness();
    ranBefore(mixed);
    for (const d of [0, 1, 2, 3, 4, 5, 6, 7]) makeSet(mixed.out, new Date(T0.getTime() - (2 / 24 + d) * D));
    for (const d of [40, 35]) makeSet(mixed.out, new Date(T0.getTime() - d * D));
    const mixedDirs = [1, 2, 3, 4, 5].map((i) => emptyOrphan(mixed, `jarvis-backup-2026010${i}T000000Z`));
    const r = await mixed.tick();
    expect(r.retention).toEqual({ paused: null, pruned: 2, orphans_removed: 1 });
    expect(mixedDirs.filter((d) => existsSync(d))).toHaveLength(4);
  });

  it("en katalog med innhold uten manifest slettes ALDRI (rapporteres), og det samme gjelder en uverifiserbar - også etter mange tikk", async () => {
    const h = harness();
    ranBefore(h);
    dailySets(h, 10);
    const truncated = emptyOrphan(h, "jarvis-backup-20260101T000000Z");
    writeFileSync(join(truncated, "jarvis.dump.age"), "halvferdig");
    const t = new Date(T0.getTime() - 30 * H);
    utimesSync(truncated, t, t);
    for (let i = 0; i < 4; i++) {
      await h.tick();
      h.advance(15 * 60_000);
    }
    expect(readdirSync(truncated)).toEqual(["jarvis.dump.age"]);
    expect(h.logs.filter((l) => l.event === "orphan_set_has_data")).toHaveLength(4);
  });

  // Som ikke-rot kan en katalog uten søketilgang gi en EKTE EACCES på manifestsjekken (rot omgår rettigheter). De øvrige feilkodene (EIO/ESTALE/…) injiseres i orphan-fs-errors.test.mjs.
  it.skipIf(process.getuid?.() === 0)("ekte EACCES på manifestsjekken under et tikk: den tomme katalogen røres ikke (uverifiserbar), og tikket er upåvirket", async () => {
    const h = harness();
    ranBefore(h);
    dailySets(h, 10);
    const orphan = emptyOrphan(h);
    chmodSync(orphan, 0o000);
    try {
      const r = await h.tick();
      expect(r.exitCode).toBe(EXIT.OK);
      expect(r.retention).toMatchObject({ orphans_removed: 0 });
      expect(existsSync(orphan)).toBe(true);
      expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "orphan_check_unverified", set: "jarvis-backup-20260101T000000Z", code: "EACCES" }));
    } finally {
      chmodSync(orphan, 0o700);
    }
    h.advance(15 * 60_000);
    await h.tick(); // tilgangen er tilbake: nå kan fraværet bevises, og den tomme katalogen ryddes
    expect(existsSync(orphan)).toBe(false);
  });

  it("fjerningen bruker rmdir: noe som dukket opp i katalogen siden skanningen slettes aldri, og feilen er ikke fatal", async () => {
    const h = harness();
    ranBefore(h);
    dailySets(h, 10);
    const orphan = emptyOrphan(h);
    // standard-avhengigheten er rmdir (ikke rekursiv): en katalog med innhold nektes av filsystemet
    const withFile = emptyOrphan(h, "jarvis-backup-20260102T000000Z");
    writeFileSync(join(withFile, "dukket-opp.age"), "x");
    expect(() => h.deps().removeEmptyDir(withFile)).toThrow(/ENOTEMPTY|not empty/i);
    expect(existsSync(join(withFile, "dukket-opp.age"))).toBe(true);
    // en feilende fjerning logges og stopper ikke tikket
    const r = await h.tick({ removeEmptyDir: () => { throw Object.assign(new Error("noe"), { code: "EBUSY" }); } });
    expect(r.exitCode).toBe(EXIT.OK);
    expect(existsSync(orphan)).toBe(true);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "orphan_set_remove_failed", code: "EBUSY" }));
  });
});

describe("WP-C2 review runde 2 M4: ubrukelig/nullstilt statusfil pauser retensjonen (`status_unusable`) til et bevis er registrert på nytt", () => {
  const statusVariants = {
    manglende: (h) => rmSync(h.config.statusFile, { force: true }),
    korrupt: (h) => writeFileSync(h.config.statusFile, "{ikke json"),
    tom: (h) => writeFileSync(h.config.statusFile, ""),
    "feil schema": (h) => writeFileSync(h.config.statusFile, JSON.stringify({ schema: 2, backup: {} })),
    "JSON null": (h) => writeFileSync(h.config.statusFile, "null"),
    "for stor": (h) => writeFileSync(h.config.statusFile, " ".repeat(300 * 1024))
  };

  for (const [variant, damage] of Object.entries(statusVariants)) {
    it(`${variant} statusfil + klokkehopp 40 døgn frem: INGENTING slettes (tidligere gikk 3 sett per tikk, også det siste verifiserte), pausen er synlig i tikkresultat, status og logg - og slippes etter et døgn uten bevis-kilde`, async () => {
      const h = harness();
      const sets = dailySets(h, 46);
      ranBefore(h);
      damage(h);
      h.set(new Date(T0.getTime() + 40 * D)); // reviewerens scenario: klokken hopper frem, alle sett ser gamle ut
      const first = await h.tick();
      expect(first.actions).toEqual(["backup"]); // nyeste sett er nå 40 d gammelt: en ny backup tas
      expect(listNames(h)).toHaveLength(47);
      expect(first.retention).toMatchObject({ paused: "status_unusable", pruned: 0 });
      expect(h.status().retention).toMatchObject({ last_skipped_reason: "status_unusable", status_reset_at: new Date(T0.getTime() + 40 * D).toISOString() });
      if (variant !== "manglende") expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "status_file_unusable" }));
      expect(h.logs).toContainEqual(expect.objectContaining({ event: "retention_paused_status_unusable" }));
      // senere tikk: fortsatt pauset (statusfilen er nå gyldig igjen, men nullstilt - pausen hviler ikke på filens gyldighet), og tikket er stille
      h.logs.length = 0;
      for (let i = 0; i < 3; i++) {
        h.advance(15 * 60_000);
        expect((await h.tick()).retention.paused).toBe("status_unusable");
      }
      expect(listNames(h)).toHaveLength(47);
      expect(h.logs.filter((l) => l.level !== "debug")).toEqual([]);
      // uten verifisering/off-site finnes det ingenting å vente på: etter et døgn (samme hold som ved et tikk-gap) slippes pausen og sletting går gradvis, 3 per tikk - men ikke før
      h.advance(5 * H);
      expect((await h.tick()).retention).toMatchObject({ paused: "status_unusable", pruned: 0 }); // 5 t inne i døgnet: klokken kan fortsatt rettes
      expect(listNames(h)).toHaveLength(47);
      h.advance(20 * H);
      const later = await h.tick();
      expect(later.retention).toMatchObject({ paused: null, pruned: 3 });
      expect(h.status().retention).toMatchObject({ last_skipped_reason: null, status_reset_at: null });
      expect(listNames(h).length).toBeGreaterThan(40); // gradvis, ikke alt på én gang
      expect(sets.length).toBe(46);
    });
  }

  it("første kjøring uten status på et system med gamle sett (sameksistens med nas-backup.sh): ingenting slettes, men det blokkerer ikke for alltid", async () => {
    const h = harness();
    for (const d of [90, 60, 45, 40]) makeSet(h.out, new Date(T0.getTime() - d * D));
    dailySets(h, 10);
    const first = await h.tick();
    expect(first.retention).toMatchObject({ paused: "status_unusable", pruned: 0 });
    expect(listNames(h)).toHaveLength(14);
    expect(h.logs).toContainEqual(expect.objectContaining({ level: "warn", event: "status_file_missing", sets_on_disk: 14 }));
    h.advance(24 * H + 30 * 60_000);
    await h.tick(); // backup tas (24 t), og holdet er over
    h.advance(15 * 60_000);
    expect((await h.tick()).retention.pruned).toBeGreaterThan(0);
  });

  it("første kjøring på en tom maskin er stille (info, ikke advarsel), og en vanlig, gyldig statusfil gir aldri pause", async () => {
    const fresh = harness();
    await fresh.tick();
    expect(fresh.logs.filter((l) => l.level === "warn")).toEqual([]);
    expect(fresh.logs).toContainEqual(expect.objectContaining({ level: "info", event: "status_file_missing", sets_on_disk: 0 }));
    const ok = harness();
    ranBefore(ok);
    dailySets(ok, 10);
    expect((await ok.tick()).retention).toEqual({ paused: null, pruned: 0, orphans_removed: 0 });
    expect(ok.status().retention.status_reset_at).toBeNull();
  });

  it("med restore-verifisering påslått varer pausen til en verifisering FAKTISK har lyktes: feiler den, slettes ingenting - uansett hvor lenge", async () => {
    const h = harness({ identity: true });
    h.verifyResult = { exitCode: 2, report: { ok: false, stage: "restore", databases: [] } };
    dailySets(h, 46);
    ranBefore(h);
    writeFileSync(h.config.statusFile, "{ikke json");
    h.set(new Date(T0.getTime() + 40 * D));
    for (let i = 0; i < 10; i++) {
      await h.tick();
      h.advance(7 * H);
    }
    expect(listNames(h).length).toBeGreaterThanOrEqual(47);
    expect(h.status().retention).toMatchObject({ last_skipped_reason: "status_unusable" });
    // verifiseringen lykkes: beviset er registrert, det siste verifiserte settet beskyttes, og slettingen går gradvis
    h.verifyResult = null;
    h.advance(7 * H);
    await h.tick(); // verifiseringen lykkes i dette tikket (etter at retensjonen allerede er pauset)
    expect(h.status().restore_verify.last_success_set).not.toBeNull();
    const verified = h.status().restore_verify.last_success_set;
    h.advance(15 * 60_000);
    const after = await h.tick();
    expect(after.retention.paused).toBeNull();
    expect(h.status().retention.status_reset_at).toBeNull();
    expect(listNames(h)).toContain(verified);
    expect(after.retention.pruned).toBeLessThanOrEqual(3);
  });

  it("med off-site påslått slippes pausen når en off-site-kopi er bekreftet; det off-site-bekreftede settet beskyttes", async () => {
    const sink = fakeSink();
    const h = harness({ sink, flags: { roles: "backup,offsite" } });
    const sets = dailySets(h, 46);
    ranBefore(h);
    writeFileSync(h.config.statusFile, JSON.stringify({ schema: 99 }));
    h.set(new Date(T0.getTime() + 40 * D));
    const first = await h.tick();
    expect(first.retention.paused).toBe("status_unusable");
    expect(first.actions).toEqual(["backup", "offsite"]);
    expect(h.status().offsite.last_set).not.toBeNull();
    h.advance(15 * 60_000);
    const second = await h.tick();
    expect(second.retention).toMatchObject({ paused: null, pruned: 3 });
    expect(listNames(h)).toContain(h.status().offsite.last_set);
    expect(sets.length).toBe(46);
  });

  it("en kvittering fra en ekstern verifiserer (restore-verify-report.json) flettes inn og gjenoppretter beviset i SAMME tikk: det rapporterte settet beskyttes, resten slettes gradvis", async () => {
    const h = harness();
    const sets = dailySets(h, 46);
    const verified = sets[40]; // langt utenfor retensjonen: kun beviset holder det i live
    ranBefore(h);
    writeFileSync(h.config.statusFile, "{ikke json");
    h.set(new Date(T0.getTime() + 40 * D));
    writeFileSync(join(h.config.stateDir, "restore-verify-report.json"), JSON.stringify({
      schema: 1, finished_at: new Date(T0.getTime() + 39 * D).toISOString(), ok: true, set: verified.name, duration_s: 9, fetch_duration_s: null, tables: 12, rows: 340, source: "offsite", error_code: null
    }));
    const r = await h.tick();
    expect(r.retention).toMatchObject({ paused: null, pruned: 3 });
    expect(h.status().restore_verify).toMatchObject({ state: "ok", last_success_set: verified.name, reported_by: "external_verifier" });
    expect(listNames(h)).toContain(verified.name);
    expect(listNames(h)).not.toContain(sets[45].name); // de eldste går først
  });

  it("selve statusfeltet normaliseres og kan ikke smugles inn som tekst eller framtid", async () => {
    const h = harness();
    ranBefore(h, (st) => { st.retention.status_reset_at = "ikke en dato"; });
    expect(h.status().retention.status_reset_at).toBeNull();
    ranBefore(h, (st) => { st.retention.status_reset_at = "2099-01-01T00:00:00.000Z"; });
    dailySets(h, 10);
    await h.tick();
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "status_timestamps_in_future_dropped", fields: expect.arrayContaining(["retention.status_reset_at"]) }));
  });
});
