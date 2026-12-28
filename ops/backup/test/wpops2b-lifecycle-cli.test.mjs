import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_FILE } from "../lib/catalog.mjs";
import { acquireLock } from "../lib/lock.mjs";
import { emptyStatus } from "../lib/state.mjs";
import { EXIT, main } from "../lifecycle.mjs";
import { cleanupTempDirs, hoursAgo, makeSet, tempDir } from "./helpers.mjs";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());
const T0 = new Date("2026-10-09T02:00:00.000Z");
const SRC = dirname(fileURLToPath(new URL("../nas-lifecycle.sh", import.meta.url)));
const SCRIPT = join(SRC, "nas-lifecycle.sh");

function world() {
  const out = tempDir("ops2b-cli-out-");
  const state = tempDir("ops2b-cli-state-");
  const statusFile = join(state, "backup-status.json");
  const catalogFile = join(state, CATALOG_FILE);
  const set = (hours) => makeSet(out, hoursAgo(T0, hours));
  const writeStatus = (mutate = () => undefined) => {
    const st = emptyStatus();
    st.created_at = hoursAgo(T0, 100).toISOString();
    mutate(st);
    writeFileSync(statusFile, JSON.stringify(st));
  };
  const status = () => JSON.parse(readFileSync(statusFile, "utf8"));
  /** Kjører kommandoen i prosessen og returnerer exit-kode + den utskrevne JSON-en. */
  const run = async (args, env = {}) => {
    const printed = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => printed.push(line));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const code = await main([...args, "--out", out, "--state-dir", state], env, { now: () => new Date(T0), log: () => undefined });
    spy.mockRestore();
    errors.mockRestore();
    return { code, json: printed.length > 0 ? JSON.parse(printed.join("\n")) : null };
  };
  return { out, state, statusFile, catalogFile, set, writeStatus, status, run };
}

describe("lifecycle.mjs catalog", () => {
  it("rebuild lager katalogen fra settene (0600) og oppretter ALDRI en statusfil; verify sier ok; show viser punktene", async () => {
    const w = world();
    const a = w.set(48);
    const b = w.set(24);
    const r = await w.run(["catalog", "rebuild"]);
    expect(r.code).toBe(EXIT.OK);
    expect(r.json).toMatchObject({ command: "catalog rebuild", ok: true, created: 2, head_seq: 2, previous_head_seq: null, problems: [] });
    expect(statSync(w.catalogFile).mode & 0o777).toBe(0o600);
    expect(existsSync(w.statusFile)).toBe(false);
    const v = await w.run(["catalog", "verify", "--json"]);
    expect(v.code).toBe(EXIT.OK);
    expect(v.json).toMatchObject({ ok: true, reason: null, entries: 2, unrecorded_sets: 0, catalog_enabled: false, last_known_good: null });
    const s = await w.run(["catalog", "show"]);
    expect(s.json.restore_points.map((p) => p.set)).toEqual([a.name, b.name]);
    expect(s.json.restore_points[0]).toMatchObject({ local: "present", intact: true, verification: "none", last_known_good: false });
  });

  it("rebuild med en statusfil oppdaterer catalog_head og lar ellers statusen stå; verify fanger deretter en avkortet hale", async () => {
    const w = world();
    const s = w.set(24);
    w.writeStatus((st) => Object.assign(st.restore_verify, { state: "ok", last_set: s.name, last_success_set: s.name, last_success_at: hoursAgo(T0, 1).toISOString(), source: "local" }));
    const r = await w.run(["catalog", "rebuild"]);
    expect(r.code).toBe(EXIT.OK);
    expect(w.status().catalog_head).toMatchObject({ seq: 2 });
    expect(w.status().restore_verify.last_success_set).toBe(s.name);
    expect((await w.run(["catalog", "show"])).json).toMatchObject({ last_known_good: s.name });
    const lines = readFileSync(w.catalogFile, "utf8").split("\n").filter(Boolean);
    writeFileSync(w.catalogFile, `${lines[0]}\n`);
    const v = await w.run(["catalog", "verify"]);
    expect(v.code).toBe(EXIT.CHECK_FAILED);
    expect(v.json).toMatchObject({ reason: "catalog_truncated", last_known_good: null, lkg_offsite: null });
    const show = await w.run(["catalog", "show"]);
    expect(show.code).toBe(EXIT.CHECK_FAILED);
    expect(show.json).toMatchObject({ reason: "catalog_truncated", restore_points: [], last_known_good: null });
    expect((await w.run(["catalog", "rebuild"])).code).toBe(EXIT.CHECK_FAILED);
    expect(readFileSync(w.catalogFile, "utf8")).toBe(`${lines[0]}\n`);
  });

  it("endret filinnhold (samme størrelse) fanges av verify, ikke av show", async () => {
    const w = world();
    const s = w.set(24);
    await w.run(["catalog", "rebuild"]);
    const file = join(s.dir, "jarvis.dump.age");
    const body = readFileSync(file);
    body[body.length - 1] ^= 0x01;
    writeFileSync(file, body);
    const v = await w.run(["catalog", "verify"]);
    expect(v.code).toBe(EXIT.CHECK_FAILED);
    expect(v.json.problems).toEqual([{ code: "set_file_mismatch", set: s.name }]);
    expect((await w.run(["catalog", "show"])).code).toBe(EXIT.OK);
  });

  it("tapt katalog med et registrert hode: rebuild nekter; --accept-lost-catalog bygger ny og melder det gamle hodet", async () => {
    const w = world();
    w.set(24);
    w.writeStatus((st) => { st.catalog_head = { seq: 7, hash: "a".repeat(64) }; });
    expect((await w.run(["catalog", "verify"])).json).toMatchObject({ reason: "catalog_missing" });
    const refused = await w.run(["catalog", "rebuild"]);
    expect(refused.code).toBe(EXIT.CHECK_FAILED);
    expect(refused.json).toMatchObject({ reason: "catalog_missing", created: 0 });
    expect(existsSync(w.catalogFile)).toBe(false);
    const accepted = await w.run(["catalog", "rebuild", "--accept-lost-catalog"]);
    expect(accepted.code).toBe(EXIT.OK);
    expect(accepted.json).toMatchObject({ created: 1, previous_head_seq: 7, head_seq: 1 });
    expect(w.status().catalog_head.seq).toBe(1);
  });

  it("en ubrukelig statusfil skrives aldri over (rebuild fører katalogen, men rører ikke statusen)", async () => {
    const w = world();
    w.set(24);
    writeFileSync(w.statusFile, "{ikke json");
    const r = await w.run(["catalog", "rebuild"]);
    expect(r.code).toBe(EXIT.OK);
    expect(readFileSync(w.statusFile, "utf8")).toBe("{ikke json");
  });

  it("opptatt lås (et tikk kjører): rebuild gjør ingenting (exit 3)", async () => {
    const w = world();
    w.set(24);
    const lock = acquireLock(join(w.state, ".backup-schedule.lock"), { now: () => new Date(T0), staleMs: 3_600_000 });
    expect(lock.acquired).toBe(true);
    try {
      const r = await w.run(["catalog", "rebuild"]);
      expect(r.code).toBe(EXIT.BUSY);
      expect(r.json).toMatchObject({ reason: "busy" });
      expect(existsSync(w.catalogFile)).toBe(false);
    } finally {
      lock.release();
    }
    expect((await w.run(["catalog", "rebuild"])).code).toBe(EXIT.OK);
  });

  it("streng argumentlesing: ukjent kommando/flagg og manglende --out = exit 1 uten å røre noe", async () => {
    const w = world();
    w.set(24);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await main(["catalog", "destroy", "--out", w.out], {})).toBe(EXIT.USAGE);
    expect(await main(["wipe"], {})).toBe(EXIT.USAGE);
    expect(await main(["catalog", "rebuild", "--out", w.out, "--acept-lost-catalog"], {})).toBe(EXIT.USAGE);
    expect(await main(["catalog", "verify"], {})).toBe(EXIT.USAGE);
    errors.mockRestore();
    expect(existsSync(join(w.out, CATALOG_FILE))).toBe(false);
  });

  it("--verbose og --json godtas; katalogen rapporteres som PÅ når flagget står", async () => {
    const w = world();
    w.set(24);
    await w.run(["catalog", "rebuild", "--verbose", "--json"]);
    expect((await w.run(["catalog", "verify"], { JARVIS_BACKUP_CATALOG: "on" })).json.catalog_enabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// nas-lifecycle.sh (stub-`node`, samme mønster som nas-schedule.test.mjs)
// ---------------------------------------------------------------------------------------------------------------------------------------------
function setup({ env = "", withRecipientFile = true } = {}) {
  const root = tempDir("nas-life-");
  mkdirSync(join(root, "ops/backup"), { recursive: true });
  mkdirSync(join(root, "bin"));
  for (const f of ["nas-lifecycle.sh", "age-docker.sh"]) {
    copyFileSync(join(SRC, f), join(root, "ops/backup", f));
    chmodSync(join(root, "ops/backup", f), 0o755);
  }
  writeFileSync(join(root, ".env"), env);
  const seen = join(root, "seen.txt");
  writeFileSync(join(root, "bin/node"), `#!/usr/bin/env bash
{ printf 'ARGS:%s\\n' "$*"; printf 'CWD:%s\\n' "$PWD"; env | grep -E '^(JARVIS_|ANTHROPIC_|SECRET_)' | sort; } >> "${seen}"
exit 0
`);
  chmodSync(join(root, "bin/node"), 0o755);
  const tools = join(root, "tools");
  mkdirSync(tools);
  for (const t of ["bash", "env", "grep", "sed", "sort", "tail", "head", "tr", "mkdir", "chmod", "dirname", "cat", "uname"]) {
    for (const dir of ["/usr/bin", "/bin"]) {
      if (existsSync(join(dir, t))) { symlinkSync(join(dir, t), join(tools, t)); break; }
    }
  }
  const recipient = join(root, "recipient");
  if (withRecipientFile) writeFileSync(recipient, "age1publicpublicpublicpublicpublicpublicpublicpublicpublicp\n");
  return {
    root, seen,
    run: (args, extraEnv = {}) => spawnSync("bash", [join(root, "ops/backup/nas-lifecycle.sh"), ...args], {
      encoding: "utf8", cwd: tempDir("nas-life-cwd-"),
      env: { PATH: `${join(root, "bin")}:${tools}`, HOME: root, JARVIS_BACKUP_RECIPIENT_FILE: recipient, ...extraEnv }
    })
  };
}

describe("nas-lifecycle.sh", () => {
  it("er gyldig bash og er kjørbar", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("catalog: videresender kommando og flagg med --out, fra repoets rot; ingen DB-passord eller andre hemmeligheter fra .env", () => {
    const env = ["JARVIS_DB_ADMIN_PASSWORD=skal-ikke-videre", "ANTHROPIC_API_KEY=sk-skal-ikke-videre", "SECRET_X=nei", "JARVIS_BACKUP_CATALOG=on", "JARVIS_BACKUP_RETAIN_DAYS=14 # kommentar\r"].join("\n");
    const { root, seen, run } = setup({ env });
    const r = run([join(root, "backups"), "catalog", "verify", "--json"]);
    expect(r.status, r.stderr).toBe(0);
    const log = readFileSync(seen, "utf8");
    expect(log).toContain(`ARGS:${join(root, "ops/backup/lifecycle.mjs")} catalog verify --out ${join(root, "backups")} --json`);
    expect(log).toContain(`CWD:${root}`);
    expect(log).toContain("JARVIS_BACKUP_CATALOG=on\n");
    expect(log).toContain("JARVIS_BACKUP_RETAIN_DAYS=14\n");
    expect(log).toContain("JARVIS_BACKUP_AGE_RECIPIENT=age1publicpublic");
    expect(log).not.toMatch(/ADMIN_PASSWORD|ANTHROPIC|SECRET_X|skal-ikke-videre/);
  });

  it("miljøet vinner over .env; uten mottakerfil kjører katalogkommandoene likevel", () => {
    const { root, seen, run } = setup({ env: "JARVIS_BACKUP_CATALOG=off\n", withRecipientFile: false });
    expect(run([join(root, "b"), "catalog", "show"], { JARVIS_BACKUP_CATALOG: "on" }).status).toBe(0);
    const log = readFileSync(seen, "utf8");
    expect(log).toContain("JARVIS_BACKUP_CATALOG=on\n");
    expect(log).not.toContain("AGE_RECIPIENT");
  });

  it("offsite-retention: videresendes med --out; kun `apply` uten age på verten bruker engangs-containeren", () => {
    const { root, seen, run } = setup({ env: "JARVIS_BACKUP_OFFSITE_RETAIN_DAYS=90\n" });
    writeFileSync(join(root, "bin/docker"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(root, "bin/docker"), 0o755);
    expect(run([join(root, "backups"), "offsite-retention", "plan", "--json"]).status).toBe(0);
    let log = readFileSync(seen, "utf8");
    expect(log).toContain(`ARGS:${join(root, "ops/backup/lifecycle.mjs")} offsite-retention plan --out ${join(root, "backups")} --json`);
    expect(log).toContain("JARVIS_BACKUP_OFFSITE_RETAIN_DAYS=90\n");
    expect(log).not.toContain("JARVIS_AGE_BIN");
    rmSync(seen);
    expect(run([join(root, "backups"), "offsite-retention", "apply"]).status).toBe(0);
    log = readFileSync(seen, "utf8");
    expect(log).toContain(`offsite-retention apply --out ${join(root, "backups")}`);
    expect(log).toContain(`JARVIS_AGE_BIN=${join(root, "ops/backup/age-docker.sh")}\n`);
  });

  it("key-check: videresendes med --out; uten underkommando; JARVIS_BACKUP_-variabler følger med, hemmeligheter ikke", () => {
    const { root, seen, run } = setup({ env: "JARVIS_BACKUP_VERIFY_IDENTITY_FILE=/x/id.txt\nJARVIS_DB_ADMIN_PASSWORD=skal-ikke-videre\n" });
    expect(run([join(root, "b"), "key-check", "--json"]).status).toBe(0);
    const log = readFileSync(seen, "utf8");
    expect(log).toContain(`ARGS:${join(root, "ops/backup/lifecycle.mjs")} key-check --out ${join(root, "b")} --json`);
    expect(log).toContain("JARVIS_BACKUP_VERIFY_IDENTITY_FILE=/x/id.txt\n");
    expect(log).not.toContain("skal-ikke-videre");
  });

  it("feilbruk = exit 1 uten å starte noe: manglende argumenter, ukjent kommando, manglende .env", () => {
    const { root, seen, run } = setup();
    for (const args of [[], [join(root, "b")], [join(root, "b"), "slett-alt"], [join(root, "b"), "catalog"], [join(root, "b"), "offsite-retention"]]) {
      expect(run(args).status, args.join(" ")).toBe(1);
    }
    expect(existsSync(seen)).toBe(false);
    rmSync(join(root, ".env"));
    const r = run([join(root, "b"), "catalog", "verify"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("finner ikke");
  });
});
