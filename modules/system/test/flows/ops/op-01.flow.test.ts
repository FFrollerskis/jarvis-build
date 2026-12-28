import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, type ApiHandle, type TenantSeed } from "../../../src/index.ts";
import { ageKeygen, backupLayout, scheduleTick, startScratchPostgres, verifySet, type AgeKey, type BackupLayout, type ScratchPostgres } from "../../support/backup-tool.ts";

/**
 * OP-01: den planlagte sikkerhetskopien ende til ende: ekte `schedule.mjs tick` (pg_dump/pg_dumpall -> age, lokal off-site, restore-verifisering i en EGEN Postgres-klynge med isolasjonsbeviset, heartbeat, statusfil)
 * og det eieren faktisk ser: selvdiagnosen i et ekte api. Kun den eksterne heartbeat-monitoren er falsk (FakeWorld).
 *
 * Bevist: før første kjøring sier selvdiagnosen ærlig at den ikke kan måle; et tikk gir krypterte sett uten klartekst, kun krypterte filer off-site, restore-verifisering med isolasjonsbevis og rydding, ren GET-heartbeat
 * (start, suksess) og en statusfil uten stier eller nøkler; feil privatnøkkel og feil databasepassord gir avslutningskode, `/fail`-ping og en ærlig selvdiagnose uten å røre tidligere sett; neste gode tikk retter det opp.
 * IKKE bevist: NAS, cron/systemd, `docker compose exec`-banen, rclone/rsync/ssh og en ekte heartbeat-tjeneste (NOT VERIFIED); tre databaser (kun harnessens Jarvis-database sikkerhetskopieres).
 * Ingen kryss-tenant-probe: sikkerhetskopien er hele databasen. Tenant-isolasjonen i den gjenopprettede basen er bevist i isolasjonsbeviset her og i OP-02.
 */
const flow = defineFlow("OP-01");

const HB_KEY = `sys-hb-backup-${randomBytes(10).toString("hex")}`;
const WRONG_PASSWORD = `feil-passord-${randomBytes(8).toString("hex")}`;
const SOURCE_TAG = "backup-status.json (ops/backup/schedule.mjs)";
const ASK = "hva er galt med deg?";

interface TickResult {
  readonly ok: boolean;
  readonly exit_code: number;
  readonly outcome: string;
  readonly actions: readonly string[];
  readonly failed: readonly string[];
}

describe(`${flow.id} planlagt sikkerhetskopi, off-site, restore-verifisering, heartbeat, statusfil og selvdiagnose`, () => {
  let system: System;
  let api: ApiHandle;
  let tenantB: TenantSeed;
  let device: OwnerDevice;
  let layout: BackupLayout;
  let age: AgeKey;
  let wrongKey: AgeKey;
  let scratch: ScratchPostgres;
  let firstSet = "";
  const heartbeatPath = `/hb/backup/${HB_KEY}`;

  const resultOf = (run: { stdout: string }): TickResult => JSON.parse(run.stdout) as TickResult;
  const sets = async (): Promise<string[]> => (existsSync(layout.outDir) ? (await readdir(layout.outDir)).filter((n) => n.startsWith("jarvis-backup-")).sort() : []);
  const statusJson = async (): Promise<Record<string, Record<string, unknown>>> => JSON.parse(await readFile(layout.statusFile, "utf8")) as Record<string, Record<string, unknown>>;
  const pings = (): string[] => system.vendors.heartbeat.pings.map((p) => p.path);
  const ask = async (): Promise<string> => {
    const res = await device.chat(ASK);
    expect(res.status, res.text).toBe(200);
    return res.text;
  };
  const scratchDatabases = async (): Promise<string[]> => {
    const client = new pg.Client({ host: "127.0.0.1", port: scratch.port, user: "postgres", password: "pw", database: "postgres" });
    await client.connect();
    try {
      return (await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'restore_verify_%'")).rows.map((r) => r.datname);
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    system = await System.create({ label: "op01" });
    system.scanner.addCanary("backup_heartbeat_key", HB_KEY);
    layout = await backupLayout(system);
    age = await ageKeygen(system, "op01-owner");
    wrongKey = await ageKeygen(system, "op01-wrong");
    scratch = await startScratchPostgres();
    tenantB = await system.db.addTenant("Op01B");
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({ flags: { JARVIS_BACKUP_STATUS_FILE: layout.statusFile } });
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: system.db.owner, deviceId: "dev-op01", kind: "windows" });
    await device.authorize();
    const deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-op01-b", kind: "windows" });
    await deviceB.authorize();
    // Rader for to tenants i kopien (rask bane, uten modell): isolasjonsbeviset etter restore kjører atferdstester med ekte tenant-kontekster.
    for (const who of [device, deviceB]) {
      const res = await who.chat("status");
      expect(res.status, res.text).toBe(200);
    }
  }, 240_000);

  afterAll(async () => {
    try {
      await system?.stop();
      await scratch?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("før første kjøring sier selvdiagnosen at den ikke kan måle backupen (aldri at den er frisk)", async () => {
    const answer = await ask();
    expect(answer).toContain("Backup-statusfilen finnes ikke");
    expect(answer).toContain(SOURCE_TAG);
    expect(answer).toMatch(/Jeg kan ikke måle:[^"\\]*backup/);
  });

  flow.step("første tikk: backup, off-site, restore-verifisering med isolasjonsbevis, ren heartbeat og en statusfil uten stier eller nøkler", async () => {
    const tick = await scheduleTick(system, { layout, age, scratch, heartbeatUrl: `${system.world.url}${heartbeatPath}` });
    expect(tick.code, tick.output).toBe(0);
    expect(resultOf(tick)).toMatchObject({ ok: true, outcome: "ok", actions: ["backup", "offsite", "verify"], failed: [] });
    const made = await sets();
    expect(made).toHaveLength(1);
    firstSet = made[0]!;

    const files = (await readdir(join(layout.outDir, firstSet))).sort();
    expect(files).toEqual(["SHA256SUMS", "globals.sql.age", `${system.db.database}.dump.age`, "manifest.json", "manifest.json.age"]);
    for (const name of files.filter((f) => f.endsWith(".age"))) {
      const bytes = await readFile(join(layout.outDir, firstSet, name));
      expect(bytes.subarray(0, 21).toString(), name).toBe("age-encryption.org/v1");
      for (const plain of [system.db.owner.tenantId, tenantB.tenantId, system.db.runtimePassword]) expect(bytes.includes(Buffer.from(plain)), name).toBe(false);
    }
    // Off-site får kun krypterte filer: verken klartekst-manifestet (tabellnavn, radtall) eller sjekksummer i klartekst.
    expect((await readdir(join(layout.offsiteDir, firstSet))).sort()).toEqual(["globals.sql.age", `${system.db.database}.dump.age`, "manifest.json.age"]);

    const status = await statusJson();
    expect(status["backup"]).toMatchObject({ state: "ok", last_set: firstSet, sets_on_disk: 1 });
    expect(status["offsite"]).toMatchObject({ state: "ok", adapter: "local" });
    expect(status["restore_verify"]).toMatchObject({ state: "ok", last_set: firstSet });
    expect(Number(status["restore_verify"]!["tables"])).toBeGreaterThan(100);
    expect(Number(status["restore_verify"]!["rows"])).toBeGreaterThan(0);
    expect((await stat(layout.statusFile)).mode & 0o777).toBe(0o644);
    const published = await readFile(layout.statusFile, "utf8");
    for (const secret of [HB_KEY, system.db.runtimePassword, age.identityFile, layout.outDir, layout.offsiteDir, "127.0.0.1"]) expect(published).not.toContain(secret);

    const heartbeat = system.vendors.heartbeat.pings;
    expect(heartbeat.map((p) => [p.path, p.bodyLength, p.userAgent])).toEqual([[`${heartbeatPath}/start`, 0, "jarvis-backup-heartbeat/1"], [heartbeatPath, 0, "jarvis-backup-heartbeat/1"]]);
    expect(tick.output).not.toContain(HB_KEY);
    expect(await scratchDatabases()).toEqual([]);

    // Isolasjonsbeviset selv (verktøyets egen rapport): kjørt mot den gjenopprettede Jarvis-basen med den ekte runtime-rollen, uten funn.
    const verify = await verifySet(system, join(layout.outDir, firstSet), age.identityFile, scratch);
    expect(verify.code, verify.output).toBe(0);
    const report = JSON.parse(verify.stdout) as { ok: boolean; databases: Array<{ database: string; isolation: { ok: boolean; roles_checked: string[]; violations_total: number } }> };
    expect(report.ok).toBe(true);
    expect(report.databases.map((d) => d.database)).toEqual([system.db.database]);
    expect(report.databases[0]!.isolation).toMatchObject({ ok: true, violations_total: 0 });
    expect(report.databases[0]!.isolation.roles_checked).toContain(system.db.runtimeUser);
    expect(await scratchDatabases()).toEqual([]);
  }, 240_000);

  flow.step("selvdiagnosen har ikke lenger noe å melde om backupen", async () => {
    const answer = await ask();
    expect(answer).not.toContain(SOURCE_TAG);
    expect(answer).not.toContain("Backup-statusfilen");
    expect(answer).not.toMatch(/Jeg kan ikke måle:[^"\\]*backup/);
  });

  flow.negative("feil privatnøkkel: restore-verifiseringen feiler (kode 4, /fail), eieren får det i selvdiagnosen og scratch ryddes", async () => {
    system.vendors.heartbeat.reset();
    const tick = await scheduleTick(system, { layout, age, scratch, verifyIdentityFile: wrongKey.identityFile, heartbeatUrl: `${system.world.url}${heartbeatPath}`, args: ["--roles", "verify", "--force-verify"] });
    expect(tick.code, tick.output).toBe(4);
    expect(resultOf(tick)).toMatchObject({ ok: false, actions: ["verify"], failed: ["verify"] });
    expect(pings()).toEqual([`${heartbeatPath}/start`, `${heartbeatPath}/fail`]);
    expect((await statusJson())["restore_verify"]).toMatchObject({ state: "failed" });
    expect(await sets()).toEqual([firstSet]);
    expect(await scratchDatabases()).toEqual([]);
    expect(await ask()).toContain("siste restore-verifisering FEILET");
  }, 120_000);

  flow.negative("feil databasepassord: backupen feiler (kode 2, /fail) uten halvferdig sett, passordet lekker ikke, og eieren får vite det", async () => {
    system.vendors.heartbeat.reset();
    const tick = await scheduleTick(system, { layout, age, scratch, adminPassword: WRONG_PASSWORD, heartbeatUrl: `${system.world.url}${heartbeatPath}`, args: ["--force-backup"] });
    expect(tick.code, tick.output).toBe(2);
    expect(resultOf(tick)).toMatchObject({ ok: false, failed: ["backup"] });
    expect(pings()).toEqual([`${heartbeatPath}/start`, `${heartbeatPath}/fail`]);
    expect(await sets()).toEqual([firstSet]);
    expect((await readdir(join(layout.offsiteDir))).filter((n) => n.startsWith("jarvis-backup-"))).toEqual([firstSet]);
    const published = await readFile(layout.statusFile, "utf8");
    expect(published).not.toContain(WRONG_PASSWORD);
    expect(tick.output).not.toContain(WRONG_PASSWORD);
    expect(await ask()).toMatch(/siste backup-forsøk feilet \(1 på rad/);
  }, 120_000);

  flow.step("neste gode tikk tar et nytt sett, verifiserer det og gjør selvdiagnosen stille igjen", async () => {
    system.vendors.heartbeat.reset();
    const tick = await scheduleTick(system, { layout, age, scratch, heartbeatUrl: `${system.world.url}${heartbeatPath}`, args: ["--force-backup", "--force-verify"] });
    expect(tick.code, tick.output).toBe(0);
    expect(resultOf(tick)).toMatchObject({ ok: true, failed: [] });
    expect(await sets()).toHaveLength(2);
    expect(pings()).toEqual([`${heartbeatPath}/start`, heartbeatPath]);
    const answer = await ask();
    expect(answer).not.toContain(SOURCE_TAG);
  }, 240_000);

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen udekkede feillinjer", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`OP-01 timings ${JSON.stringify(system.timings)}`);
  });
});
