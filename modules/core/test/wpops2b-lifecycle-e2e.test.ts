import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { CATALOG_FILE, readCatalog } from "../../../ops/backup/lib/catalog.mjs";
import { loadScheduleConfig } from "../../../ops/backup/lib/config.mjs";
import { LOCAL_MARKER } from "../../../ops/backup/lib/offsite.mjs";
import { EXIT, buildDefaultDeps, listCompleteSets, runTick } from "../../../ops/backup/lib/schedule.mjs";
import { readStatusFile } from "../../../ops/backup/lib/state.mjs";
import { findBinary } from "../../../ops/backup/lib/tools.mjs";
import { EXIT as CLI_EXIT, main } from "../../../ops/backup/lifecycle.mjs";

/**
 * OPS2b del a1, OP-08 og OP-09 mot EKTE verktøy: alle ekte migrasjoner, to Postgres-klynger (kilde + scratch), ekte `pg_dump`/`pg_restore`/`age`, ekte lokal off-site-adapter (med markørfil).
 * Ingen NAS, ingen Docker, ingen rclone/rsync: det er NOT VERIFIED (se runbooken).
 */
const haveTools = ["pg_dump", "pg_restore", "pg_dumpall", "psql", "age", "age-keygen"].every((t) => findBinary(t));
/** Utdataene fra `lifecycle.mjs --json`: kun feltene testen leser. */
type CliJson = { reason?: string | null; state?: string; selected?: string[]; removed: string[]; restore_points?: unknown[] };
const DB_PASSWORD = "pw";
const DAY = 86_400_000;
const BACKUP_CLI = fileURLToPath(new URL("../../../ops/backup/jarvis-backup.mjs", import.meta.url));

let stopSource: (() => Promise<void>) | undefined;
let stopScratch: (() => Promise<void>) | undefined;
let sourcePort = 0;
let scratchPort = 0;
let work = "";
let identityFile = "";
let recipient = "";
let latestMigration = "";

async function startCluster() {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ops2b-"));
  return startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: DB_PASSWORD, port, persistent: false }));
}

async function exec(port: number, database: string, sql: string) {
  const client = new pg.Client({ host: "127.0.0.1", port, user: "postgres", password: DB_PASSWORD, database });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

if (process.env["CI"]) {
  it("CI har pg_dump/pg_restore/pg_dumpall/psql/age (ellers hadde OPS2b-kjeden stille blitt hoppet over)", () => {
    expect(haveTools).toBe(true);
  });
}

describe.skipIf(!haveTools)("OPS2b: katalog, off-site-retensjon og nøkkelhygiene mot ekte verktøy", () => {
  let out = "";
  let usb = "";
  let exportDir = "";
  let env: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    const a = await startCluster();
    const b = await startCluster();
    stopSource = a.stop;
    stopScratch = b.stop;
    sourcePort = a.port;
    scratchPort = b.port;
    for (const db of ["jarvis", "infisical", "langfuse"]) await a.postgres.createDatabase(db);
    const admin = new pg.Pool({ host: "127.0.0.1", port: sourcePort, user: "postgres", password: DB_PASSWORD, database: "jarvis" });
    admin.on("error", () => undefined);
    await runMigrations(admin);
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-ops2b-a', 'A', 'business'), ('tenant-ops2b-b', 'B', 'business')");
    latestMigration = (await admin.query("SELECT name FROM schema_migrations ORDER BY name COLLATE \"C\" DESC LIMIT 1")).rows[0].name as string;
    await admin.end();
    await exec(sourcePort, "infisical", "CREATE TABLE secrets (id int); INSERT INTO secrets VALUES (1),(2)");
    await exec(sourcePort, "langfuse", "CREATE TABLE traces (id int); INSERT INTO traces SELECT g FROM generate_series(1,7) g");

    work = mkdtempSync(join(tmpdir(), "jarvis-ops2b-work-"));
    identityFile = join(work, "identity.txt");
    execFileSync(findBinary("age-keygen")!, ["-o", identityFile], { stdio: "pipe" });
    recipient = readFileSync(identityFile, "utf8").match(/public key: (age1\S+)/)![1]!;
    out = join(work, "backups");
    usb = join(work, "usb");
    exportDir = join(work, "status-pub");
    mkdirSync(usb);
    writeFileSync(join(usb, LOCAL_MARKER), "");
    env = {
      ...process.env,
      JARVIS_DB_ADMIN_USER: "postgres",
      JARVIS_DB_ADMIN_PASSWORD: DB_PASSWORD,
      JARVIS_SCRATCH_DB_PASSWORD: DB_PASSWORD,
      JARVIS_BACKUP_AGE_RECIPIENT: recipient,
      JARVIS_BACKUP_OFFSITE_LOCAL_DIR: usb,
      JARVIS_BACKUP_OFFSITE_LOCAL_ALLOW_SAME_DEVICE: "true",
      JARVIS_BACKUP_VERIFY_IDENTITY_FILE: identityFile,
      JARVIS_BACKUP_VERIFY_SCRATCH_HOST: "127.0.0.1",
      JARVIS_BACKUP_VERIFY_SCRATCH_PORT: String(scratchPort),
      JARVIS_BACKUP_CATALOG: "on",
      JARVIS_BACKUP_OFFSITE_RETAIN_DAYS: "7",
      JARVIS_BACKUP_OFFSITE_KEEP_NEWEST: "2"
    };
  }, 300_000);

  afterAll(async () => {
    await stopSource?.();
    await stopScratch?.();
    if (work) rmSync(work, { recursive: true, force: true });
  }, 120_000);

  const config = (flags: Record<string, string | boolean> = {}, extra: Record<string, string> = {}) =>
    loadScheduleConfig({ out, mode: "direct", host: "127.0.0.1", port: String(sourcePort), "status-export-dir": exportDir, ...flags }, { ...env, ...extra });
  const tick = async (flags: Record<string, string | boolean> = {}, extra: Record<string, string> = {}) => {
    const cfg = config(flags, extra);
    const logs: string[] = [];
    const result = await runTick(cfg, buildDefaultDeps(cfg, { ...env, ...extra }, { log: (level: string, event: string) => logs.push(`${level}:${event}`) }), { ...env, ...extra });
    return { result, cfg, logs };
  };
  const cli = async (args: string[], extra: Record<string, string> = {}) => {
    const printed: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => { printed.push(line); });
    const code = await main([...args, "--out", out, "--json"], { ...env, JARVIS_BACKUP_STATUS_EXPORT_DIR: exportDir, ...extra }, { log: () => undefined });
    spy.mockRestore();
    return { code, json: JSON.parse(printed.join("\n")) as CliJson };
  };
  const kinds = (file: string) => readCatalog(file).entries.map((e) => e.kind);
  const remoteSets = () => readdirSync(usb).filter((n) => n.startsWith("jarvis-backup-")).sort();
  const stampName = (daysAgo: number) => `jarvis-backup-${new Date(Date.now() - daysAgo * DAY).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`;
  /** Snur én byte (samme størrelse) og gir en funksjon som legger den tilbake. */
  const flipByte = (file: string) => {
    const original = readFileSync(file);
    const changed = Buffer.from(original);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
    writeFileSync(file, changed);
    return () => writeFileSync(file, original);
  };

  it("OP-08: tikk med katalog-flagget på -> backup + off-site + restore-verifisering; katalogen kjeder settet, eksporten viser siste kjente gode, verify hasher alt og oppdager en avkortet hale", async () => {
    const { result, cfg, logs } = await tick();
    expect(result, logs.join(",")).toMatchObject({ exitCode: EXIT.OK, outcome: "ok", actions: ["backup", "offsite", "verify"], failed: [] });
    const [set] = listCompleteSets(out);
    expect(JSON.parse(readFileSync(join(set!.dir, "manifest.json"), "utf8")).schema_head).toBe(latestMigration);

    const catalogFile = join(cfg.stateDir, CATALOG_FILE);
    expect(kinds(catalogFile)).toEqual(["set_created", "offsite_confirmed", "restore_verified"]);
    const exported = JSON.parse(readFileSync(join(exportDir, "backup-status.json"), "utf8"));
    expect(exported.catalog).toMatchObject({ state: "ok", restore_points: 1, head_seq: 3, last_known_good: { set: set!.name, offsite: true } });
    expect(exported.offsite_retention).toMatchObject({ state: "paused", code: "status_unusable", mode: "plan", removed: 0 }); // første tikk noensinne: ingen sletting før et bevis er registrert
    expect(JSON.stringify(exported)).not.toMatch(/usb|127\.0\.0\.1|identity/i);

    const shown = await cli(["catalog", "show"]);
    expect(shown.code).toBe(CLI_EXIT.OK);
    expect(shown.json["restore_points"]).toMatchObject([{ set: set!.name, verification: "passed", last_known_good: true, lkg_offsite: true, schema_head: latestMigration, local: "present" }]);
    const verified = await cli(["catalog", "verify"]);
    expect(verified.code).toBe(CLI_EXIT.OK);
    expect(verified.json).toMatchObject({ ok: true, entries: 3, last_known_good: set!.name, lkg_offsite: set!.name });

    // samme størrelse, annet innhold: bare hashingen av hver fil kan se det
    const restoreDump = flipByte(join(set!.dir, "jarvis.dump.age"));
    expect((await cli(["catalog", "verify"])).code).toBe(CLI_EXIT.CHECK_FAILED);
    restoreDump();

    const full = readFileSync(catalogFile, "utf8");
    writeFileSync(catalogFile, `${full.trimEnd().split("\n").slice(0, -1).join("\n")}\n`);
    const cut = await cli(["catalog", "verify"]);
    expect([cut.code, cut.json["reason"]]).toEqual([CLI_EXIT.CHECK_FAILED, "catalog_truncated"]);
    writeFileSync(catalogFile, full);
    const saved = readFileSync(cfg.statusFile, "utf8"); // samme lengde, annen hode-linje enn statusen husker
    const swapped = JSON.parse(saved);
    swapped.catalog_head.hash = "0".repeat(64);
    writeFileSync(cfg.statusFile, JSON.stringify(swapped));
    expect((await cli(["catalog", "verify"])).json["reason"]).toBe("catalog_head_mismatch");
    writeFileSync(cfg.statusFile, saved);

    // katalogflagget styrer `schema_head` også for den manuelle CLI-en: uten det er manifestet uendret
    const manual = (name: string, extra: Record<string, string>) => {
      const dir = join(work, name);
      execFileSync(process.execPath, [BACKUP_CLI, "backup", "--out", dir, "--mode", "direct", "--host", "127.0.0.1", "--port", String(sourcePort)], { env: { ...env, ...extra }, stdio: "pipe" });
      return JSON.parse(readFileSync(join(listCompleteSets(dir)[0]!.dir, "manifest.json"), "utf8"));
    };
    expect(manual("manual-off", { JARVIS_BACKUP_CATALOG: "" })).not.toHaveProperty("schema_head");
    expect(manual("manual-on", {}).schema_head).toBe(latestMigration);

    const keys = await cli(["key-check"]);
    expect(keys.code, JSON.stringify(keys.json)).toBe(CLI_EXIT.OK);
    expect(keys.json).toMatchObject({ key_colocation: "none", recipient_check: "match", coverage: "FULL", manifests_checked: 1 });
    expect(readStatusFile(cfg.statusFile).status.restore_verify.state).toBe("ok");
  }, 300_000);

  it("OP-09: plan sletter ingenting; apply fjerner de 3 eldste i det ekte lokale off-site-målet (aldri et vernet sett, og ikke noe når nyeste kopi er endret); neste tikk tar resten", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100)); // settnavnet har sekundoppløsning
    const second = await tick({ "force-backup": true }); // to ekte sett: KEEP_NEWEST=2 krever to BEKREFTEDE nyere enn det som slettes
    expect(second.result, second.logs.join(",")).toMatchObject({ exitCode: EXIT.OK });
    const real = remoteSets();
    expect(real).toEqual(listCompleteSets(out).map((s) => s.name));
    const newest = real.at(-1)!;
    const planted = [40, 30, 20, 15, 10].map(stampName);
    for (const name of planted) cpSync(join(usb, newest), join(usb, name), { recursive: true });
    const before = remoteSets();
    expect(before).toHaveLength(7);
    const cfg = config();
    const status = JSON.parse(readFileSync(cfg.statusFile, "utf8"));
    status.restore_verify.last_success_set = planted[1]; // et vernet sett (siste restore-verifiserte) som er gammelt nok til å slettes
    writeFileSync(cfg.statusFile, JSON.stringify(status));
    const eligible = [planted[0], planted[2], planted[3], planted[4]];

    const plan = await cli(["offsite-retention", "plan"]);
    expect([plan.code, plan.json["state"]]).toEqual([CLI_EXIT.OK, "planned"]);
    expect(plan.json["selected"]).toEqual(eligible);
    expect(remoteSets()).toEqual(before);

    const apply = () => cli(["offsite-retention", "apply"], { JARVIS_BACKUP_OFFSITE_PRUNE: "apply" });
    const restoreRemote = flipByte(join(usb, newest, "jarvis.dump.age"));
    const tampered = await apply();
    expect([tampered.code, tampered.json["state"], tampered.json["reason"]]).toEqual([CLI_EXIT.CHECK_FAILED, "failed", "offsite_retention_verify_failed"]);
    expect(remoteSets()).toEqual(before);
    restoreRemote();

    const applied = await apply();
    expect([applied.code, applied.json["state"], applied.json["removed"]]).toEqual([CLI_EXIT.OK, "ok", eligible.slice(0, 3)]);
    expect(remoteSets()).toEqual(before.filter((n) => !applied.json["removed"].includes(n)));
    expect(existsSync(join(usb, newest, "jarvis.dump.age"))).toBe(true);
    expect(kinds(join(cfg.stateDir, CATALOG_FILE)).filter((k) => k === "pruned_offsite")).toHaveLength(3);
    expect(readStatusFile(cfg.statusFile).status.offsite_retention).toMatchObject({ state: "ok", mode: "apply", removed: 3 });

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const { result, logs } = await tick({ "force-backup": true }, { JARVIS_BACKUP_OFFSITE_PRUNE: "apply" });
    expect(result, logs.join(",")).toMatchObject({ exitCode: EXIT.OK, offsite_retention: { state: "ok", removed: 1 } });
    expect(remoteSets()).toEqual([planted[1], ...listCompleteSets(out).map((s) => s.name)].sort());
    expect((await cli(["catalog", "verify"])).code).toBe(CLI_EXIT.OK);
  }, 300_000);
});
