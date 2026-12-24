import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { PgTaskQueue } from "@jarvis/tasks";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4b FLYTTEST: den EKTE `worker-main.ts` som egen prosess (samme `node --experimental-transform-types`-kommando som i docker-compose) mot embedded Postgres med app-rollen. Ingen leverandørnøkler og ingen modell; kunnskapskilden er en
 * filsystemmappe og embeddingen lokal. Den beviser koblingen i selve prosessen (tekstvakter og sammensetningstester kan ikke det): med nødbremsen PÅ fra oppstart og deretter ULESBAR claimes ingen oppgaver og ingen kunnskap synkes (utløpt
 * innhold slettes likevel), og når bremsen er AV tar prosessen igjen uten omstart. En forhåndslasting (`--import`) avslutter barnet hvis testprosessen forsvinner; alt annet er produksjonskommandoen. Prosessen lytter ikke på noen port.
 */
const WORKER_MAIN = fileURLToPath(new URL("../src/worker-main.ts", import.meta.url));
/** Hvis testprosessen dør uten å rydde, avslutter barnet seg selv (ingen etterlatte prosesser). */
const PARENT_WATCH = `data:text/javascript,${encodeURIComponent("const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(70); }, 500).unref();")}`;
const TENANT = "tenant-sfx4b-proc";
const OWNER = "person-sfx4b-proc";

let db: H0Db;
let child: ChildProcess | undefined;
let base = "";
let home = "";
let output = "";

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const killOnExit = (): void => { child?.kill("SIGKILL"); };

async function until(what: string, condition: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`workeren avsluttet (kode ${String(child.exitCode)}) mens testen ventet på: ${what}\n${output.slice(-3000)}`);
    if (Date.now() > deadline) throw new Error(`tidsavbrudd: ${what}\n${output.slice(-3000)}`);
    await sleep(250);
  }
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

const lines = (): string[] => output.split("\n");
/** Årsakene i logglinjene `sweep_skipped_kill_switch` for én jobb. */
function skips(job: string): string[] {
  return lines().flatMap((line) => {
    if (!line.includes("\"msg\":\"sweep_skipped_kill_switch\"") || !line.includes(`"job":"${job}"`)) return [];
    return [(JSON.parse(line.slice(line.indexOf("{"))) as { reason: string }).reason];
  });
}

const contract = (): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: TENANT, goal: "flyttest", acceptance_criteria: ["ferdig"], input: { data: { prompt: "hei" }, trust_level: "internal", provenance: "test" },
  allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
});

async function enqueue(count: number): Promise<string[]> {
  const queue = new PgTaskQueue(db.appPool);
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const job = contract();
    await queue.enqueue(TENANT, job);
    ids.push(job.task_id);
  }
  return ids;
}

const statuses = async (ids: string[]): Promise<string[]> => (await db.adminPool.query<{ status: string }>("SELECT status FROM tasks WHERE task_id = ANY($1) ORDER BY task_id", [ids])).rows.map((row) => row.status);
const documentCount = async (): Promise<number> => Number((await db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM knowledge_documents WHERE tenant_id = $1", [TENANT])).rows[0]?.n ?? "0");

async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await db.adminPool.query("INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'flyttest', $1, now())", [OWNER]);
  } else {
    await db.adminPool.query("DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'");
  }
}

/** Et dokument som for lengst er utløpt (kildens frist er 30 dager). */
async function insertExpiredDocument(): Promise<void> {
  const id = `doc-${randomUUID()}`;
  await db.adminPool.query(
    `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, modified_at)
     VALUES ($1, $2, 'personal', 'filesystem', 'kilde-a', $1, $1, 'Gammelt testnotat', 'Gammel testtekst.', 'text/markdown', 'h', '2020-01-01T00:00:00Z')`,
    [id, TENANT]
  );
}

async function startWorker(kbRoot: string): Promise<void> {
  const port = (db.appPool as unknown as { options: { port: number } }).options.port;
  child = spawn(process.execPath, ["--experimental-transform-types", "--import", PARENT_WATCH, WORKER_MAIN], {
    cwd: home,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home,
      JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: "jarvis_h0", JARVIS_DB_PASSWORD: "pw2",
      JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flyt",
      JARVIS_KNOWLEDGE_FS_ROOTS: base,
      JARVIS_KNOWLEDGE_SOURCES: JSON.stringify([{ id: "kilde-a", kind: "filesystem", memory_space: "personal", path: kbRoot, retention_days: 30 }])
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  process.once("exit", killOnExit);
  const collect = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-600_000); };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  await until("jarvis-worker started", () => output.includes("\"msg\":\"jarvis-worker started\""), 120_000);
}

beforeAll(async () => {
  db = await startH0Db("sfx4bproc");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  base = await realpath(await mkdtemp(join(tmpdir(), "jarvis-sfx4b-kb-")));
  home = await mkdtemp(join(tmpdir(), "jarvis-sfx4b-worker-home-"));
}, 300_000);

afterAll(async () => {
  await stopWorker();
  process.removeListener("exit", killOnExit);
  await db?.stop();
  for (const dir of [base, home]) {
    if (dir !== "") await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}, 120_000);

describe("SECFIX4b den ekte worker-prosessen under nødbremsen", () => {
  it("bremsen PÅ fra oppstart og deretter ULESBAR: ingen claim og ingen kunnskapssynk, utløpt innhold slettes likevel; når bremsen er AV tar prosessen igjen uten omstart", async () => {
    const root = join(base, "notater");
    await mkdir(root);
    await writeFile(join(root, "notat.md"), "# Testnotat\nDette er en liten testtekst for kunnskapssynken.\n");
    const early = await enqueue(2);
    await insertExpiredDocument();
    await setBrake(true);
    await startWorker(root);

    // PÅ: første dreneringstikk kommer etter 2 s og første synk-runde etter 30 s; begge skal være hoppet over.
    await until("synk-runden er hoppet over (PÅ)", () => skips("knowledge-sync-runner").length > 0, 60_000);
    await until("det utløpte dokumentet er slettet, og ingenting er synket", async () => (await documentCount()) === 0, 15_000);
    await sleep(4_000); // en synk eller en claim som likevel startet ville ha rukket å vises
    expect(await statuses(early), "PÅ: ingen claim").toEqual(["created", "created"]);
    expect(await documentCount(), "PÅ: ingen kunnskap").toBe(0);
    expect(skips("executive-drain"), "én dempet linje per jobb").toEqual(["kill_switch_active"]);
    expect(skips("knowledge-sync-runner")).toEqual(["kill_switch_active"]);

    // ULESBAR: app-rollen får ikke lese bryteren, og raden er borte - bare lesefeilen holder igjen.
    await db.adminPool.query("REVOKE SELECT ON owner_control_state FROM jarvis_app");
    await setBrake(false);
    await expect(db.appPool.query("SELECT 1 FROM owner_control_state")).rejects.toThrow(/permission denied/);
    const during = await enqueue(2);
    await sleep(35_000); // minst ett synk-tikk (30 s) og mange dreneringstikk (2 s)
    expect(await statuses(early), "ULESBAR: ingen claim").toEqual(["created", "created"]);
    expect(await statuses(during)).toEqual(["created", "created"]);
    expect(await documentCount(), "ULESBAR: ingen kunnskap").toBe(0);

    // AV: samme prosess tar igjen.
    await db.adminPool.query("GRANT SELECT ON owner_control_state TO jarvis_app");
    await until("alle oppgavene claimes", async () => (await statuses([...early, ...during])).every((status) => status !== "created"), 30_000);
    await until("kunnskapssynken tar igjen", async () => (await documentCount()) > 0, 75_000);
    expect(lines().filter((line) => /drain_error|[Uu]nhandled|TypeError|ReferenceError/.test(line))).toEqual([]);
  }, 420_000);
});
