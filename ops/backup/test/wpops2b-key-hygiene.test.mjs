import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { identityInside, isSuspiciousName, recipientCheck, runKeyCheck, scanDirectory } from "../lib/key-hygiene.mjs";
import { OffsiteError, createOffsiteSink, parseOffsiteConfig } from "../lib/offsite.mjs";
import { listCompleteSets } from "../lib/schedule.mjs";
import { EXIT, main } from "../lifecycle.mjs";
import { RECIPIENT, cleanupTempDirs, hoursAgo, makeSet, tempDir } from "./helpers.mjs";
import { createHash } from "node:crypto";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

const T0 = new Date("2026-10-09T02:00:00.000Z");
// Satt sammen ved kjøring (samme grunn som i koden): testfilen skal ikke selv se ut som en nøkkel.
const IDENTITY_LINE = `${["AGE", "SECRET", "KEY", ""].join("-")}1${"Q".repeat(58)}\n`;
const fingerprint = (recipient) => createHash("sha256").update(recipient).digest("hex").slice(0, 16);
const DIR_MODE = 0o700;

/** Sett med riktig mottaker-avtrykk (makeSet skriver et fast, «feil» avtrykk). */
function goodSet(out, hoursBack, recipient = RECIPIENT) {
  const set = makeSet(out, hoursAgo(T0, hoursBack));
  const file = join(set.dir, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), recipient_fingerprint: fingerprint(recipient) }));
  return set;
}
const completeSets = (out) => listCompleteSets(out, { nowMs: T0.getTime() });

describe("OPS2b A6 innholdssniff", () => {
  const withKey = (path) => writeFileSync(path, `# created: x\n${IDENTITY_LINE}`);

  it("en vanlig backup-mappe gir `none`; en identitetsfil i en undermappe gir `detected` (uansett store/små bokstaver og filnavn)", () => {
    const out = tempDir("ops2b-kh-");
    goodSet(out, 24);
    expect(scanDirectory(out)).toMatchObject({ result: "none", suspects: 0 });
    mkdirSync(join(out, "notes"));
    withKey(join(out, "notes", "nothing-suspicious.txt"));
    expect(scanDirectory(out)).toMatchObject({ result: "detected", suspects: 1 });
    writeFileSync(join(out, "notes", "lower.txt"), IDENTITY_LINE.toLowerCase());
    expect(scanDirectory(out).suspects).toBe(2);
  });

  it("symlenker følges aldri, store age-filer leses ikke, og det som ikke kan leses, avkuttes eller er for stort gir `unknown` (aldri en stille `none`)", () => {
    const root = tempDir("ops2b-kh2-");
    const dir = join(root, "dir");
    const outside = join(root, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
    withKey(join(outside, "key.txt"));
    symlinkSync(join(outside, "key.txt"), join(dir, "link.txt"));
    symlinkSync(outside, join(dir, "linkdir"));
    expect(scanDirectory(dir)).toMatchObject({ result: "none", files_scanned: 0 });
    writeFileSync(join(dir, "big.dump.age"), `age-encryption.org/v1\n${IDENTITY_LINE}`);
    expect(scanDirectory(dir, { maxBytes: 10 })).toMatchObject({ result: "none", files_scanned: 0 }); // chiffertekst
    writeFileSync(join(dir, "big.bin"), `${"x".repeat(3 * 1024 * 1024 - 5)}${IDENTITY_LINE}`); // nøkkelen ligger over en bitgrense
    expect(scanDirectory(dir, { maxBytes: 10 })).toMatchObject({ result: "detected", files_scanned: 1 });
    expect(scanDirectory(dir, { maxBytes: 10, maxStreamBytes: 1024 })).toMatchObject({ result: "unknown", suspects: 0 });
    expect(scanDirectory(dir, { maxBytes: 10, maxStreamTotal: 1024 })).toMatchObject({ result: "unknown", suspects: 0 });

    const deep = tempDir("ops2b-kh3-");
    mkdirSync(join(deep, "a", "b"), { recursive: true });
    writeFileSync(join(deep, "a", "b", "f"), "x");
    expect(scanDirectory(deep, { maxDepth: 3 })).toMatchObject({ result: "none" });
    expect(scanDirectory(deep, { maxDepth: 2 })).toMatchObject({ result: "unknown" });
    expect(scanDirectory(deep, { maxEntries: 2 })).toMatchObject({ result: "unknown" });
    expect(scanDirectory(join(deep, "missing"))).toMatchObject({ result: "unknown" });

    const locked = join(deep, "locked");
    mkdirSync(locked, DIR_MODE);
    withKey(join(locked, "k"));
    chmodSync(join(locked, "k"), 0o000);
    try {
      expect(scanDirectory(locked)).toMatchObject({ result: "unknown" }); // EACCES på filen
    } finally {
      chmodSync(join(locked, "k"), 0o600);
    }
  });

  it("UTF-16-kodet identitet oppdages; en nøkkelaktig fil uten synlig nøkkel (kryptert eller ukjent form) gir `unknown`, våre egne settfiler gjør ikke", () => {
    const wide = tempDir("ops2b-kh5-");
    writeFileSync(join(wide, "note.txt"), Buffer.from(`\ufeff${IDENTITY_LINE}`, "utf16le"));
    expect(scanDirectory(wide)).toMatchObject({ result: "detected", suspects: 1 });
    const be = tempDir("ops2b-kh6-");
    writeFileSync(join(be, "note.txt"), Buffer.from(IDENTITY_LINE, "utf16le").swap16());
    expect(scanDirectory(be)).toMatchObject({ result: "detected" });
    const named = tempDir("ops2b-kh7-");
    writeFileSync(join(named, "identity.age"), "age-encryption.org/v1\n-> scrypt x\n");
    expect(scanDirectory(named)).toMatchObject({ result: "unknown", suspects: 0, suspicious_names: 1 });
    const own = tempDir("ops2b-kh8-");
    writeFileSync(join(own, "secret.dump.age"), "age-encryption.org/v1\n");
    expect(scanDirectory(own)).toMatchObject({ result: "none", suspicious_names: 0 });
  });

  it("den KONFIGURERTE identitetsfilen inne i en backup-mappe oppdages; utenfor, manglende eller bare en symlenke ut gjør det ikke", () => {
    const root = tempDir("ops2b-kh4-");
    const dir = join(root, "backups");
    const outside = join(root, "vault");
    mkdirSync(dir);
    mkdirSync(outside);
    writeFileSync(join(dir, "id.txt"), "x");
    writeFileSync(join(outside, "id.txt"), "x");
    symlinkSync(join(outside, "id.txt"), join(dir, "pointer"));
    expect(identityInside(dir, join(dir, "id.txt"))).toBe(true);
    expect(identityInside(dir, join(outside, "id.txt"))).toBe(false);
    expect(identityInside(dir, join(dir, "missing"))).toBe(false);
    expect(identityInside(dir, join(dir, "pointer"))).toBe(false);
    expect(identityInside(dir, dir)).toBe(false);
    expect(identityInside(dir, join(root, "backups-other"))).toBe(false);
  });

  it("navneheuristikken: nøkkelaktige navn, aldri våre egne settfiler", () => {
    for (const name of ["identity.txt", "my-identity", "secret.txt", "private.key", "age-key.txt", "age_key", "agekey", "keys.txt", "key.txt", "x.pem", "x.agekey", "server.identity", "PRIVATE"]) expect(isSuspiciousName(name), name).toBe(true);
    for (const name of ["jarvis.dump.age", "secret.dump.age", "globals.sql.age", "manifest.json.age", "SHA256SUMS", "manifest.json", "notes.txt", "monkeys.txt.bak", ".jarvis-offsite-target"]) expect(isSuspiciousName(name), name).toBe(false);
  });
});

describe("OPS2b A6 mottakersjekk", () => {
  it("match / mismatch / unknown (uten eller ugyldig mottaker, ingen sett, ulesbart manifest)", () => {
    const out = tempDir("ops2b-rc-");
    const other = `age1${"p".repeat(58)}`;
    goodSet(out, 72);
    goodSet(out, 48);
    goodSet(out, 24);
    expect(recipientCheck(RECIPIENT, completeSets(out))).toEqual({ result: "match", manifests_checked: 3 });
    expect(recipientCheck(other, completeSets(out))).toEqual({ result: "mismatch", manifests_checked: 3 });
    expect(recipientCheck(undefined, completeSets(out))).toEqual({ result: "unknown", manifests_checked: 0 });
    expect(recipientCheck("AGE-SECRET", completeSets(out))).toEqual({ result: "unknown", manifests_checked: 0 });
    expect(recipientCheck(RECIPIENT, [])).toEqual({ result: "unknown", manifests_checked: 0 });
    expect(recipientCheck(RECIPIENT, [{ dir: join(out, "missing") }])).toEqual({ result: "unknown", manifests_checked: 0 });
  });

  it("kun de 3 nyeste sjekkes; ett eldre avvik teller ikke, ett nytt gjør det", () => {
    const out = tempDir("ops2b-rc2-");
    goodSet(out, 96, `age1${"p".repeat(58)}`);
    goodSet(out, 72);
    goodSet(out, 48);
    goodSet(out, 24);
    expect(recipientCheck(RECIPIENT, completeSets(out))).toEqual({ result: "match", manifests_checked: 3 });
    goodSet(out, 1, `age1${"p".repeat(58)}`);
    expect(recipientCheck(RECIPIENT, completeSets(out)).result).toBe("mismatch");
  });
});

describe("OPS2b A6 sammenstillingen", () => {
  const sets = (out) => completeSets(out);
  const clean = () => {
    const out = tempDir("ops2b-run-");
    goodSet(out, 24);
    return { out, locations: [{ location: "backup", dir: out }] };
  };

  it("rent: none + FULL + match; funn i et sted gir `detected` med kun stiklassen", async () => {
    const { out, locations } = clean();
    await expect(runKeyCheck({ locations, recipient: RECIPIENT, sets: sets(out) })).resolves.toMatchObject({ key_colocation: "none", detected_in: [], coverage: "FULL", recipient_check: "match", manifests_checked: 1 });
    const exp = tempDir("ops2b-exp-");
    writeFileSync(join(exp, "k.txt"), IDENTITY_LINE);
    const r = await runKeyCheck({ locations: [...locations, { location: "export", dir: exp }], recipient: RECIPIENT, sets: sets(out) });
    expect(r).toMatchObject({ key_colocation: "detected", detected_in: ["export"] });
    expect(JSON.stringify(r)).not.toContain(exp);
    expect(JSON.stringify(r)).not.toContain("k.txt");
  });

  it("konfigurert identitetsfil inne i en sjekket mappe = detected (også når innholdet ikke ligner en nøkkel)", async () => {
    const { out, locations } = clean();
    writeFileSync(join(out, "vault-file"), "noe annet");
    await expect(runKeyCheck({ locations, identityFile: join(out, "vault-file"), recipient: RECIPIENT, sets: sets(out) })).resolves.toMatchObject({ key_colocation: "detected", detected_in: ["backup"] });
  });

  it("fjernmål (kun navn) = PARTIAL: none/detected; uten listNames, med feil eller avkuttet = unknown; ugyldig off-site-konfig = unknown", async () => {
    const { out, locations } = clean();
    const run = (remoteSink, more = {}) => runKeyCheck({ locations, remoteSink, recipient: RECIPIENT, sets: sets(out), ...more });
    await expect(run({ listNames: async () => ({ names: ["jarvis.dump.age"], truncated: false }) })).resolves.toMatchObject({ key_colocation: "none", coverage: "PARTIAL" });
    await expect(run({ listNames: async () => ({ names: ["identity.txt", "a.pem"], truncated: false }) })).resolves.toMatchObject({ key_colocation: "detected", detected_in: ["offsite_remote"] });
    await expect(run({ listNames: async () => ({ names: [], truncated: true }) })).resolves.toMatchObject({ key_colocation: "unknown" });
    await expect(run({ listNames: async () => { throw new OffsiteError("offsite_failed", "nede"); } })).resolves.toMatchObject({ key_colocation: "unknown" });
    await expect(run({})).resolves.toMatchObject({ key_colocation: "unknown" });
    await expect(run(null, { unreadableOffsite: true })).resolves.toMatchObject({ key_colocation: "unknown", coverage: "PARTIAL" });
  });

  it("rclone: rekursiv navnelisting (kun lesing), exit 3 = tomt, filnavn (ikke mapper) returneres", async () => {
    const calls = [];
    const listing = JSON.stringify([{ Path: "jarvis-backup-x", Name: "jarvis-backup-x", IsDir: true }, { Path: "jarvis-backup-x/a.dump.age", Name: "a.dump.age", IsDir: false, Size: 1 }, { Path: "identity.txt", IsDir: false }]);
    const sinkWith = (response) => createOffsiteSink({ adapter: "rclone", remote: "mitt-b2:jarvis", timeoutMs: 600_000 }, {
      sourceDir: "/x",
      run: async (file, args) => { calls.push([file, ...args]); return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: null, ...response }; }
    });
    await expect(sinkWith({ stdout: listing }).listNames()).resolves.toEqual({ names: ["a.dump.age", "identity.txt"], truncated: false });
    expect(calls[0]).toEqual(["rclone", "lsjson", "-R", "--no-modtime", "--no-mimetype", "mitt-b2:jarvis"]);
    await expect(sinkWith({ code: 3 }).listNames()).resolves.toEqual({ names: [], truncated: false });
    await expect(sinkWith({ code: 1, stderr: "x" }).listNames()).rejects.toBeInstanceOf(OffsiteError);
    await expect(sinkWith({ stdout: "[]", truncated: true }).listNames()).resolves.toMatchObject({ truncated: true });
  });

  it("rsync_ssh: `--list-only -r`, kun filer (ikke mapper/lenker), basisnavn", async () => {
    const calls = [];
    const stdout = [
      "drwx------          4,096 2026/10/09 02:00:00 jarvis-backup-20261009T020000Z",
      "-rw-------            123 2026/10/09 02:00:00 jarvis-backup-20261009T020000Z/jarvis.dump.age",
      "lrwxrwxrwx             11 2026/10/09 02:00:00 link -> somewhere",
      "-rw-------             64 2026/10/09 02:00:00 sub dir/identity.txt"
    ].join("\n");
    const sink = createOffsiteSink(parseOffsiteConfig({ JARVIS_BACKUP_OFFSITE_SSH: "backup@annen-vert.lan:/srv/jarvis" }), {
      sourceDir: "/x",
      run: async (file, args) => { calls.push([file, ...args]); return { code: 0, stdout, stderr: "", timedOut: false, truncated: false, spawnError: null }; }
    });
    await expect(sink.listNames()).resolves.toEqual({ names: ["jarvis.dump.age", "identity.txt"], truncated: false });
    expect(calls[0].slice(0, 3)).toEqual(["rsync", "--list-only", "-r"]);
    expect(calls[0].at(-1)).toBe("backup@annen-vert.lan:/srv/jarvis/");
  });
});

describe("OPS2b A6 lifecycle.mjs key-check", () => {
  function world() {
    const out = tempDir("ops2b-kc-out-");
    const exportDir = tempDir("ops2b-kc-export-");
    goodSet(out, 24);
    const run = async (env = {}, injected = {}) => {
      const printed = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line) => printed.push(line));
      const code = await main(["key-check", "--out", out, "--json"], { JARVIS_BACKUP_AGE_RECIPIENT: RECIPIENT, JARVIS_BACKUP_STATUS_EXPORT_DIR: exportDir, ...env }, { now: () => new Date(T0), log: () => undefined, ...injected });
      spy.mockRestore();
      return { code, text: printed.join("\n"), json: printed.length > 0 ? JSON.parse(printed.join("\n")) : null };
    };
    return { out, exportDir, run };
  }
  const snapshot = (dir) => readdirSync(dir, { recursive: true }).sort().join("|");

  it("rent oppsett: exit 0; funn (eksportmappen) eller feil mottaker: exit 2; utdata uten stier/filnavn; ingenting endres", async () => {
    const w = world();
    const ok = await w.run();
    expect([ok.code, ok.json.key_colocation, ok.json.recipient_check, ok.json.coverage]).toEqual([EXIT.OK, "none", "match", "FULL"]);
    writeFileSync(join(w.exportDir, "leak.txt"), IDENTITY_LINE);
    const before = [snapshot(w.out), snapshot(w.exportDir)];
    const found = await w.run();
    expect([found.code, found.json.key_colocation, found.json.detected_in]).toEqual([EXIT.CHECK_FAILED, "detected", ["export"]]);
    expect(found.text).not.toContain(w.out);
    expect(found.text).not.toContain("leak.txt");
    expect([snapshot(w.out), snapshot(w.exportDir)]).toEqual(before);

    const wrong = await world().run({ JARVIS_BACKUP_AGE_RECIPIENT: `age1${"p".repeat(58)}` });
    expect([wrong.code, wrong.json.recipient_check]).toEqual([EXIT.CHECK_FAILED, "mismatch"]);
  });

  it("uten mottaker: kan ikke avgjøres = exit 4; lokalt off-site-mål med nøkkel oppdages; fjernmål sjekkes kun på navn", async () => {
    const w = world();
    const noRecipient = await w.run({ JARVIS_BACKUP_AGE_RECIPIENT: "" });
    expect([noRecipient.code, noRecipient.json.recipient_check]).toEqual([EXIT.UNKNOWN, "unknown"]);

    const target = tempDir("ops2b-kc-target-");
    writeFileSync(join(target, ".jarvis-offsite-target"), "");
    writeFileSync(join(target, "forgotten"), IDENTITY_LINE);
    const local = await w.run({ JARVIS_BACKUP_OFFSITE_LOCAL_DIR: target });
    expect([local.code, local.json.detected_in]).toEqual([EXIT.CHECK_FAILED, ["offsite_local"]]);

    const unmounted = tempDir("ops2b-kc-unmounted-"); // tom mappe uten markør = umontert disk
    const open = await w.run({ JARVIS_BACKUP_OFFSITE_LOCAL_DIR: unmounted });
    expect([open.code, open.json.key_colocation, open.json.coverage]).toEqual([EXIT.UNKNOWN, "unknown", "PARTIAL"]);
    const state = tempDir("ops2b-kc-state-"); // PC-rapporter og katalog ligger her: den sjekkes også
    writeFileSync(join(state, "forgotten"), IDENTITY_LINE);
    const inState = await w.run({ JARVIS_BACKUP_STATE_DIR: state });
    expect([inState.code, inState.json.detected_in]).toEqual([EXIT.CHECK_FAILED, ["state"]]);

    const remote = await w.run({ JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE: "mitt-b2:jarvis" }, { sink: { listNames: async () => ({ names: ["x.dump.age"], truncated: false }) } });
    expect([remote.code, remote.json.coverage, remote.json.key_colocation]).toEqual([EXIT.OK, "PARTIAL", "none"]);
    const broken = await w.run({ JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE: "-flagg" });
    expect([broken.code, broken.json.key_colocation]).toEqual([EXIT.UNKNOWN, "unknown"]);
  });
});
