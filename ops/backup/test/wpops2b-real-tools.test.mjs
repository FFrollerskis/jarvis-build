import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOffsiteSink, parseOffsiteConfig, prepareSetForOffsite } from "../lib/offsite.mjs";
import { minimalEnv, runProcess } from "../lib/proc.mjs";
import { findBinary } from "../lib/tools.mjs";
import { RECIPIENT, cleanupTempDirs, fakeEncryptManifest, hoursAgo, makeSet, tempDir } from "./helpers.mjs";

/**
 * OPS2b: argv, exit-koder og utdataformat mot EKTE rclone (lokal backend) og rsync (lokale stier). Hoppes over når verktøyene ikke finnes (da er dette NOT VERIFIED). Dette er IKKE en prøve mot en
 * skyleverandør, ssh eller NAS. Kjør f.eks. med verktøyene på PATH (rsync trenger libpopt; LD_LIBRARY_PATH videreføres).
 */
const rclone = findBinary("rclone");
const rsync = findBinary("rsync");
afterEach(cleanupTempDirs);

/** Kjører de ekte binærfilene med en lukket miljøkopi. rsync: `-e ssh` og `u@h:`-prefikset tas bort slik at listingen går mot en lokal sti (parsingen av ekte utdata er det som prøves). */
function realRun(root) {
  const env = {
    ...minimalEnv(), RCLONE_CONFIG_TL_TYPE: "local", RCLONE_CONFIG: join(root, "rclone.conf"),
    ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {})
  };
  writeFileSync(join(root, "rclone.conf"), "");
  return (file, args, options) => {
    const argv = file === "rsync" ? args.filter((a, i) => a !== "-e" && args[i - 1] !== "-e").map((a) => (a.startsWith("u@h:") ? a.slice(4) : a)) : args;
    return runProcess(file === "rclone" ? rclone : file === "rsync" ? rsync : file, argv, { env, ...options });
  };
}

function makeSets(out, days) {
  const now = new Date();
  return days.map((d) => makeSet(out, hoursAgo(now, d * 24 + 1)));
}
const prepare = (dir) => prepareSetForOffsite(dir, { recipient: RECIPIENT, encryptManifest: fakeEncryptManifest });

describe.skipIf(!rclone)("OPS2b: ekte rclone (lokal backend)", () => {
  it("manglende mål = tom liste og `removed: false` (exit 3); push/verify/list/listNames; purge av ETT sett og idempotent gjentak", async () => {
    const root = tempDir("ops2b-rclone-");
    const out = join(root, "out");
    const target = join(root, "offsite");
    mkdirSync(out);
    const sink = createOffsiteSink(parseOffsiteConfig({ JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE: `tl:${target}` }), { run: realRun(root) });
    expect(await sink.list()).toEqual([]);
    expect(await sink.listNames()).toEqual({ names: [], truncated: false });
    expect(await sink.remove("jarvis-backup-20200101T000000Z")).toEqual({ removed: false });

    const sets = makeSets(out, [30, 20, 0]);
    for (const set of sets) expect((await sink.push(await prepare(set.dir))).verification).toBe("sha256");
    writeFileSync(join(target, "note.txt"), "x");
    expect(await sink.list()).toEqual(sets.map((s) => s.name));
    expect((await sink.listNames()).names).toContain("manifest.json.age");

    expect(await sink.remove(sets[0].name)).toEqual({ removed: true });
    expect(await sink.remove(sets[0].name)).toEqual({ removed: false });
    expect(readdirSync(target).sort()).toEqual([sets[1].name, sets[2].name, "note.txt"].sort());

    writeFileSync(join(target, sets[2].name, "jarvis.dump.age"), "tuklet");
    await expect(sink.verify(await prepare(sets[2].dir))).rejects.toMatchObject({ code: "offsite_verify_failed" });
  }, 120_000);
});

describe.skipIf(!rsync)("OPS2b: ekte rsync (lokale stier)", () => {
  it("parser `--list-only` (katalognavn) og `--list-only -r` (filnavn, også med mellomrom) fra ekte utdata", async () => {
    const root = tempDir("ops2b-rsync-");
    const out = join(root, "out");
    const target = join(root, "offsite");
    mkdirSync(out);
    mkdirSync(target);
    const sink = createOffsiteSink(parseOffsiteConfig({ JARVIS_BACKUP_OFFSITE_SSH: `u@h:${target}` }), { run: realRun(root) });
    const [set] = makeSets(out, [0]);
    expect((await sink.push(await prepare(set.dir))).verification).toBe("checksum_dry_run");
    writeFileSync(join(target, "identity.txt"), "x");
    writeFileSync(join(target, "en fil med mellomrom.key"), "x");
    expect(await sink.list()).toEqual([set.name]);
    const listed = await sink.listNames();
    expect(listed.truncated).toBe(false);
    expect(listed.names).toEqual(expect.arrayContaining(["identity.txt", "en fil med mellomrom.key", "manifest.json.age"]));
  }, 120_000);
});
