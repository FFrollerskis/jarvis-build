import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import EmbeddedPostgres from "embedded-postgres";
import { LOCAL_MARKER } from "../../../../ops/backup/lib/offsite.mjs";
import { REPO_ROOT, type System } from "../../src/index.ts";
import { onHardExit } from "../../src/process-manager.ts";
import { killPostmasterOf } from "../../src/proc-table.ts";

/**
 * Sikkerhetskopiverktøyet (`ops/backup/`) slik eierens cron kjører det på verten: ekte CLI som egen Node-prosess med ekte `pg_dump`/`pg_restore`/`psql`/`age`. Verktøyet er IKKE en compose-tjeneste, så det kjøres uten
 * harnessens preload (det starter nettopp disse binærene) og med en minimal env: kun det kommandolinjen og runbooken ber om, aldri testprosessens egen env. Vertens krav: `postgresql-client` (hovedversjon minst serverens) og `age`.
 */

const run = promisify(execFile);
const SCHEDULE_CLI = join(REPO_ROOT, "ops", "backup", "schedule.mjs");
const BACKUP_CLI = join(REPO_ROOT, "ops", "backup", "jarvis-backup.mjs");
/** Passordet til den kastbare scratch-klyngen (kun loopback, i testens tmp-mappe). */
const SCRATCH_PASSWORD = "pw";

export interface ToolRun {
  readonly code: number;
  /** Verktøyets JSON-resultat (stdout). */
  readonly stdout: string;
  /** stdout + stderr samlet (alt verktøyet skrev). */
  readonly output: string;
}

export interface AgeKey {
  readonly identityFile: string;
  readonly recipient: string;
}

export interface ScratchPostgres {
  readonly port: number;
  stop(): Promise<void>;
}

export interface BackupLayout {
  readonly outDir: string;
  readonly stateDir: string;
  /** Den offentlige statuseksporten api-et leser (`JARVIS_BACKUP_STATUS_FILE` peker dit). */
  readonly statusFile: string;
  readonly offsiteDir: string;
}

/** Mappene et NAS-oppsett har: sett, intern state, offentlig eksport og et «annet medium» for off-site (med markørfilen adapteren krever). */
export async function backupLayout(system: System): Promise<BackupLayout> {
  const root = join(system.tmp, "backup");
  const layout: BackupLayout = { outDir: join(root, "sets"), stateDir: join(root, "state"), statusFile: join(root, "status-pub", "backup-status.json"), offsiteDir: join(root, "offsite") };
  await mkdir(layout.offsiteDir, { recursive: true });
  await writeFile(join(layout.offsiteDir, LOCAL_MARKER), "");
  return layout;
}

/** Et nytt age-nøkkelpar (den private filen ligger hos «verifisereren», aldri i backup-mappen). */
export async function ageKeygen(system: System, name: string): Promise<AgeKey> {
  const identityFile = join(system.tmp, `${name}.age-identity.txt`);
  const { stderr, stdout } = await run("age-keygen", ["-o", identityFile]);
  const recipient = /public key: (age1\S+)/i.exec(`${stderr}\n${stdout}`)?.[1];
  if (recipient === undefined) throw new Error("age_keygen_ga_ingen_offentlig_nokkel");
  return { identityFile, recipient };
}

/** En egen, tom Postgres-klynge (annen `system_identifier` enn kilden): det restore-verifiseringen krever av en scratch-server. */
export async function startScratchPostgres(): Promise<ScratchPostgres> {
  const dataDir = await mkdtemp(join(tmpdir(), "jarvis-sys-scratch-"));
  const unhook = onHardExit(() => {
    killPostmasterOf(dataDir);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dataDir, user: "postgres", password: SCRATCH_PASSWORD, port, persistent: false }));
  return {
    port: leased.port,
    stop: async () => {
      await leased.stop();
      await rm(dataDir, { recursive: true, force: true });
      unhook();
    }
  };
}

function toolEnv(system: System, extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: join(system.tmp, "home"),
    JARVIS_DB_ADMIN_USER: system.db.adminUser,
    JARVIS_DB_ADMIN_PASSWORD: system.db.adminPassword,
    ...extra
  };
}

async function runTool(script: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<ToolRun> {
  try {
    const { stdout, stderr } = await run(process.execPath, [script, ...args], { env, cwd: REPO_ROOT, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, output: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof failed.code !== "number") throw error;
    return { code: failed.code, stdout: failed.stdout ?? "", output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
}

export interface TickOptions {
  readonly layout: BackupLayout;
  readonly age: AgeKey;
  /** Privatnøkkelen restore-verifiseringen får (standard: `age` sin egen; en annen nøkkel simulerer feil nøkkel). */
  readonly verifyIdentityFile?: string;
  readonly scratch?: ScratchPostgres;
  readonly heartbeatUrl?: string;
  /** Feil passord til kilden (simulerer en ødelagt tilgang). */
  readonly adminPassword?: string;
  readonly args?: readonly string[];
}

/** Ett tikk av den planlagte kjeden (`schedule.mjs tick`), direkte mot harnessens database. */
export async function scheduleTick(system: System, options: TickOptions): Promise<ToolRun> {
  const { layout, age, scratch } = options;
  const env = toolEnv(system, {
    ...(options.adminPassword === undefined ? {} : { JARVIS_DB_ADMIN_PASSWORD: options.adminPassword }),
    JARVIS_BACKUP_AGE_RECIPIENT: age.recipient,
    JARVIS_BACKUP_OFFSITE_LOCAL_DIR: layout.offsiteDir,
    JARVIS_BACKUP_OFFSITE_LOCAL_ALLOW_SAME_DEVICE: "true",
    ...(scratch === undefined ? {} : {
      JARVIS_BACKUP_VERIFY_IDENTITY_FILE: options.verifyIdentityFile ?? age.identityFile,
      JARVIS_BACKUP_VERIFY_SCRATCH_HOST: "127.0.0.1",
      JARVIS_BACKUP_VERIFY_SCRATCH_PORT: String(scratch.port),
      JARVIS_SCRATCH_DB_PASSWORD: SCRATCH_PASSWORD
    }),
    ...(options.heartbeatUrl === undefined ? {} : { JARVIS_BACKUP_HEARTBEAT_URL: options.heartbeatUrl })
  });
  return runTool(SCHEDULE_CLI, [
    "tick", "--mode", "direct", "--host", system.db.host, "--port", String(system.db.port), "--user", system.db.adminUser, "--databases", system.db.database,
    "--out", layout.outDir, "--state-dir", layout.stateDir, "--status-export-dir", join(layout.statusFile, ".."), "--json", ...(options.args ?? [])
  ], env);
}

/**
 * Gjenoppretting til en (tom) database slik operatøren gjør det etter runbooken: `age -d` av dumpen rett inn i `pg_restore` (ingen klartekst på disk). Roller og globale objekter finnes allerede på serveren.
 * Kaster med begge verktøyenes stderr hvis en av dem feiler.
 */
export async function restoreSet(system: System, setDir: string, identityFile: string, database: string): Promise<void> {
  const env = { PATH: "/usr/bin:/bin", HOME: join(system.tmp, "home"), PGPASSWORD: system.db.adminPassword };
  const decrypt = spawn("age", ["-d", "-i", identityFile, join(setDir, `${system.db.database}.dump.age`)], { env, stdio: ["ignore", "pipe", "pipe"] });
  const restore = spawn("pg_restore", ["-h", system.db.host, "-p", String(system.db.port), "-U", system.db.adminUser, "-d", database, "--exit-on-error", "--no-password"], { env, stdio: ["pipe", "ignore", "pipe"] });
  decrypt.stdout.pipe(restore.stdin);
  restore.stdin.on("error", () => undefined); // EPIPE hvis pg_restore avslutter før dumpen er ferdig lest
  const errors: string[] = [];
  const finished = (child: typeof decrypt | typeof restore, tool: string): Promise<number | null> =>
    new Promise((resolve, reject) => {
      child.stderr?.on("data", (chunk: Buffer) => errors.push(`${tool}: ${chunk.toString()}`));
      child.on("error", reject);
      child.on("close", resolve);
    });
  const [decryptCode, restoreCode] = await Promise.all([finished(decrypt, "age"), finished(restore, "pg_restore")]);
  if (decryptCode !== 0 || restoreCode !== 0) throw new Error(`restore_feilet:age=${decryptCode}:pg_restore=${restoreCode}\n${errors.join("").slice(-2000)}`);
}

/** Restore-verifiseringen for ett sett (`jarvis-backup.mjs verify`), mot en egen scratch-klynge. */
export async function verifySet(system: System, setDir: string, identityFile: string, scratch: ScratchPostgres): Promise<ToolRun> {
  return runTool(BACKUP_CLI, ["verify", "--set", setDir, "--identity", identityFile, "--scratch-host", "127.0.0.1", "--scratch-port", String(scratch.port)], toolEnv(system, { JARVIS_SCRATCH_DB_PASSWORD: SCRATCH_PASSWORD }));
}
