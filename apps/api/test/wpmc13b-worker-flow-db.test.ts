import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-MC13b FLYTTEST: den EKTE `worker-main.ts` som egen prosess (samme kommando som i compose) mot embedded Postgres med app-rollen. Ingen leverandørnøkler, ingen nettverkskall (vakthundens varsel feiler på manglende Telegram-token og
 * logges). `off`: ingen observerbar forskjell. `observe`/`enforce`: sjekkpunkter og sinkfiler lages, et inngrep i databasen meldes gjennom vakthunden og en sikkerhetsrevisjonsrad. Ugyldig konfigurasjon stopper workeren.
 */
const WORKER_MAIN = fileURLToPath(new URL("../src/worker-main.ts", import.meta.url));
const ACK_MAIN = fileURLToPath(new URL("../src/audit-sink-ack-main.ts", import.meta.url));
/** Hvis testprosessen dør uten å rydde, avslutter barnet seg selv (ingen etterlatte prosesser). */
const PARENT_WATCH = `data:text/javascript,${encodeURIComponent("const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(70); }, 500).unref();")}`;
const CLEAN = "tenant-mc13b-clean";
const BROKEN = "tenant-mc13b-broken";
const OWNER = "person-mc13b-flow";

let db: H0Db;
let child: ChildProcess | undefined;
let home = "";
let output = "";

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const killOnExit = (): void => { child?.kill("SIGKILL"); };

async function until(what: string, condition: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`workeren avsluttet (kode ${String(child.exitCode)}) mens testen ventet på: ${what}\n${output.slice(-3000)}`);
    if (Date.now() > deadline) throw new Error(`tidsavbrudd: ${what}\n${output.slice(-3000)}`);
    await sleep(200);
  }
}

function processEnv(extra: Record<string, string>): Record<string, string> {
  const port = (db.appPool as unknown as { options: { port: number } }).options.port;
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home,
    JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: "jarvis_h0", JARVIS_DB_PASSWORD: "pw2",
    JARVIS_TENANT_ID: CLEAN, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flyt",
    JARVIS_WATCHDOG_INTERVAL_MS: "1000",
    ...extra
  };
}

/** Eierens kvittering slik den kjøres: en egen prosess med worker sitt miljø. */
async function acknowledge(dir: string, args: readonly string[] = []): Promise<{ code: number | null; text: string }> {
  const proc = spawn(process.execPath, ["--experimental-transform-types", "--import", PARENT_WATCH, ACK_MAIN, ...args], { cwd: home, env: processEnv({ JARVIS_MC_AUDIT_CHECKPOINT_DIR: dir }), stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  const collect = (chunk: Buffer): void => { text += chunk.toString(); };
  proc.stdout?.on("data", collect);
  proc.stderr?.on("data", collect);
  const code = await new Promise<number | null>((done) => { proc.once("exit", (c) => done(c)); });
  return { code, text };
}

function spawnWorker(extra: Record<string, string>): ChildProcess {
  output = "";
  const proc = spawn(process.execPath, ["--experimental-transform-types", "--import", PARENT_WATCH, WORKER_MAIN], {
    cwd: home,
    env: processEnv(extra),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const collect = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-600_000); };
  proc.stdout?.on("data", collect);
  proc.stderr?.on("data", collect);
  child = proc;
  return proc;
}

async function startWorker(extra: Record<string, string>): Promise<void> {
  spawnWorker(extra);
  await until("jarvis-worker started", () => output.includes("\"msg\":\"jarvis-worker started\""), 120_000);
}

/** Starter en worker som skal nekte: venter på avslutning og gir utskriften. */
async function refused(extra: Record<string, string>): Promise<string> {
  const proc = spawnWorker(extra);
  const code = await new Promise<number | null>((done) => { proc.once("exit", (c) => done(c)); });
  expect(code).not.toBe(0);
  expect(output).not.toContain("jarvis-worker started");
  return output;
}

async function stopWorker(): Promise<void> {
  const proc = child;
  if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((done) => {
    const hard = setTimeout(() => proc.kill("SIGKILL"), 5_000);
    proc.once("exit", () => { clearTimeout(hard); done(); });
    proc.kill("SIGTERM");
  });
}

const count = async (sql: string, values: unknown[] = []): Promise<number> => Number((await db.adminPool.query<{ n: string }>(sql, values)).rows[0]?.n ?? "0");
const guardMode = (): string | undefined => {
  const line = output.split("\n").find((l) => l.includes("\"msg\":\"guard_switch_modes\""));
  return line === undefined ? undefined : (JSON.parse(line.slice(line.indexOf("{"))) as { modes: Record<string, string> }).modes["JARVIS_MC_AUDIT_CHAIN"];
};

beforeAll(async () => {
  db = await startH0Db("mc13bflow");
  await seedTenants(db.adminPool, [{ tenant_id: CLEAN, person_id: OWNER }]);
  await db.adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [BROKEN]);
  for (const tenant of [CLEAN, BROKEN]) {
    await withTenantTransaction(db.appPool, tenant, async (client) => {
      for (let i = 0; i < 3; i += 1) await writeAudit(client, { tenant_id: tenant, person_id: OWNER }, { type: "memory.add", payload: { i } });
    });
  }
  // inngrep som superbruker: en rad i BROKEN endres med append-only-vakten slått av
  await db.adminPool.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only");
  await db.adminPool.query("UPDATE audit_events SET reason = 'endret' WHERE audit_id = (SELECT min(audit_id) FROM audit_events WHERE tenant_id = $1)", [BROKEN]);
  await db.adminPool.query("ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only");
  home = await mkdtemp(join(tmpdir(), "jarvis-mc13b-worker-home-"));
  process.once("exit", killOnExit);
}, 300_000);

afterAll(async () => {
  await stopWorker();
  process.removeListener("exit", killOnExit);
  await db?.stop();
  if (home !== "") await rm(home, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

describe("den ekte workeren", () => {
  it("AV (standard): ingen jobb, ingen sjekk, ingen filer - også med mappen satt", async () => {
    const dir = join(home, "av-mappe");
    await startWorker({ JARVIS_MC_AUDIT_CHECKPOINT_DIR: dir });
    await sleep(3_500);
    expect(guardMode()).toBe("off");
    expect(output).not.toContain("audit_chain");
    expect(await count("SELECT count(*)::text AS n FROM audit_checkpoints")).toBe(0);
    expect(await count("SELECT count(*)::text AS n FROM audit_events WHERE type = 'security.audit_chain_violation'")).toBe(0);
    await expect(readdir(dir)).rejects.toThrow();
    await stopWorker();
  }, 180_000);

  it("eierens kvittering: viser og stopper ved brudd, skriver kun med --confirm og --accept-violations; uten absolutt mappe avvises den", async () => {
    const dir = join(home, "observe-mappe");
    expect((await acknowledge("relativ")).code).toBe(2);
    for (const args of [[], ["--confirm"]]) {
      const refusedRun = await acknowledge(dir, args);
      expect(refusedRun.code, refusedRun.text).toBe(1);
      expect(refusedRun.text).toContain("event_hash_mismatch");
      expect(refusedRun.text).toContain("\"applied\":false");
      expect(refusedRun.text).toContain("Stoppet:");
      expect(refusedRun.text.includes("Ingenting er skrevet")).toBe(args.length === 0);
      await expect(readdir(dir)).rejects.toThrow();
    }
    const accepted = await acknowledge(dir, ["--confirm", "--accept-violations"]);
    expect(accepted.code, accepted.text).toBe(0);
    expect(accepted.text).toContain("\"applied\":true");
    expect(await readdir(dir)).toContain(".jarvis-audit-sink.json");
    expect(await count("SELECT count(*)::text AS n FROM audit_events WHERE tenant_id = $1 AND type = 'security.audit_sink_acknowledgement_started'", [BROKEN])).toBe(1);
  }, 180_000);

  it("observe: rene tenanter får sjekkpunkt og sinkfil; den manipulerte meldes i revisjonen og av vakthunden, og får ikke sjekkpunkt", async () => {
    const dir = join(home, "observe-mappe");
    await startWorker({ JARVIS_MC_AUDIT_CHAIN: "observe", JARVIS_MC_AUDIT_CHECKPOINT_DIR: dir });
    expect(guardMode()).toBe("observe");
    await until("vakthunden varsler revisjonskjeden", () => /"msg":"watchdog_alert_delivery_failed","check":"audit_chain"/.test(output), 60_000);
    await until("sjekkpunkt for den rene tenanten", async () => (await count("SELECT count(*)::text AS n FROM audit_checkpoints WHERE tenant_id = $1", [CLEAN])) > 0, 30_000);
    expect(await count("SELECT count(*)::text AS n FROM audit_checkpoints WHERE tenant_id = $1", [BROKEN])).toBe(0);
    expect(await count("SELECT count(*)::text AS n FROM audit_events WHERE tenant_id = $1 AND type = 'security.audit_chain_violation'", [BROKEN])).toBe(1);
    expect(await count("SELECT count(*)::text AS n FROM audit_events WHERE tenant_id = $1 AND type = 'security.audit_chain_violation'", [CLEAN])).toBe(0);
    expect(output).toContain("\"msg\":\"audit_chain_violation\"");
    expect(output).toContain("event_hash_mismatch");
    await until("sinkfil", async () => (await readdir(dir)).some((name) => name.endsWith(".jsonl")), 30_000);
    await stopWorker();
  }, 180_000);

  it("enforce med skrivbar mappe starter og lager sjekkpunkter (også etter omstart, uten å doble dem)", async () => {
    const dir = join(home, "enforce-mappe");
    const before = await count("SELECT count(*)::text AS n FROM audit_checkpoints WHERE tenant_id = $1", [CLEAN]);
    await withTenantTransaction(db.appPool, CLEAN, (client) => writeAudit(client, { tenant_id: CLEAN, person_id: OWNER }, { type: "memory.update" }));
    await startWorker({ JARVIS_MC_AUDIT_CHAIN: "enforce", JARVIS_MC_AUDIT_CHECKPOINT_DIR: dir });
    expect(guardMode()).toBe("enforce");
    await until("nytt sjekkpunkt", async () => (await count("SELECT count(*)::text AS n FROM audit_checkpoints WHERE tenant_id = $1", [CLEAN])) > before, 30_000);
    // en ukvittert mappe varsles og får ingenting skrevet
    await until("varsel om ukvittert sink", () => output.includes("sink_unacknowledged"), 30_000);
    await stopWorker();
    expect((await readdir(dir)).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
    expect(await count("SELECT count(*)::text AS n FROM (SELECT tenant_id, audit_domain, to_seq FROM audit_checkpoints GROUP BY 1, 2, 3 HAVING count(*) > 1) d")).toBe(0);
  }, 180_000);

  it("ugyldig konfigurasjon stopper workeren før den starter: ukjent modus, enforce uten mappe, enforce med uskrivbar mappe", async () => {
    const file = join(home, "en-fil");
    await writeFile(file, "x");
    const unknown = await refused({ JARVIS_MC_AUDIT_CHAIN: "enforced" });
    expect(unknown).toContain("audit_chain_flag_invalid");
    expect(guardMode()).toBe("invalid");
    expect(unknown).not.toContain("enforced");
    expect(await refused({ JARVIS_MC_AUDIT_CHAIN: "enforce" })).toContain("audit_chain_dir_required");
    expect(await refused({ JARVIS_MC_AUDIT_CHAIN: "enforce", JARVIS_MC_AUDIT_CHECKPOINT_DIR: file })).toContain("audit_chain_dir_unwritable");
    expect(await refused({ JARVIS_MC_AUDIT_CHAIN: "observe", JARVIS_MC_AUDIT_CHECKPOINT_DIR: "relativ/sti" })).toContain("audit_chain_dir_invalid");
  }, 240_000);
});
