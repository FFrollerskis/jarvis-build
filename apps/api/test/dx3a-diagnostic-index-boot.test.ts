import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { IncidentService } from "@jarvis/incidents";

/**
 * WP-DX3a kobling: den EKTE `main.ts` startes som egen prosess (samme kommando som i docker-compose) mot ekte Postgres med alle migrasjoner. Flyttesten bygger komposisjonen selv
 * og overlever en fjernet linje i `main.ts`; denne testen gjør ikke det.
 *   B1  flagget PÅ: en hendelse som lå der før oppstart får avtrykk og treff av api-prosessens egen timer (laveste tillatte intervall)
 *   B2  flagget usatt (intervallet satt, så en feil påslått jobb ville vist seg): ingen treffrad og ingen `diagnostic_index_`-linje
 *   B3  flagget PÅ med ugyldig intervall: oppstarten nektes (exit 1) før api-et lytter
 * Alt er syntetisk; ingen leverandør, ingen modell. Incident-produsentene er AV (flagget deres er usatt), så hendelsene her åpnes av testen.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_dx3_boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-dx3boot";
const PERSON = "person-dx3boot";
const DB = "jarvis_dx3_boot";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let rt: pg.Pool;
let port = 0;
const children: ChildProcess[] = [];

interface Running {
  readonly child: ChildProcess;
  readonly getLog: () => string;
  readonly exited: () => number | null | undefined;
}

async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

async function spawnApi(extra: Record<string, string>): Promise<Running> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(port),
    JARVIS_DB_NAME: DB,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT,
    JARVIS_OWNER_PERSON_ID: PERSON,
    JARVIS_OWNER_NAME: "Boot",
    JARVIS_API_PORT: await freePort(),
    ...extra
  };
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], {
    env, cwd: await mkdtemp(join(tmpdir(), "jarvis-dx3-boot-")), stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  let log = "";
  let exited: number | null | undefined;
  child.on("exit", (code) => { exited = code; });
  const onData = (buf: Buffer): void => { log += buf.toString(); };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return { child, getLog: () => log, exited: () => exited };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string, getLog: () => string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${what}\n${getLog().slice(-2500)}`);
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 8_000).unref();
  });
}

async function listening(extra: Record<string, string>): Promise<Running> {
  const api = await spawnApi(extra);
  await waitFor(() => api.getLog().includes("jarvis-api listening") || api.exited() !== undefined, 150_000, "api listening", api.getLog);
  if (api.exited() !== undefined) throw new Error(`api avsluttet (exit ${String(api.exited())}) før listening:\n${api.getLog().slice(-2500)}`);
  return api;
}

async function openIncident(check: string): Promise<string> {
  const result = await new IncidentService(rt).openFromFact(TENANT, "business", {
    source_kind: "watchdog", subject: check, title: `Hendelse for ${check}`, severity: "normal", observed_at: new Date().toISOString(),
    evidence: { source_type: "health_check", source_ref: check, summary: `observert for ${check}` }
  });
  if (result.action === "suppressed") throw new Error(`suppressed: ${result.reason}`);
  return result.incident.incident_id;
}

const matchOf = async (incidentId: string): Promise<Array<{ outcome: string; fingerprint_id: string | null }>> =>
  (await admin.query("SELECT outcome, fingerprint_id FROM incident_fingerprint_matches WHERE incident_id = $1", [incidentId])).rows as Array<{ outcome: string; fingerprint_id: string | null }>;

const linesWith = (log: string, needle: string): string[] => log.split("\n").filter((l) => l.includes(needle));

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx3-boot-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase(DB);
  admin = new pg.Pool({ host: "127.0.0.1", port, database: DB, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Boot','business') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Boot') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-dx3boot-b','${TENANT}','business') ON CONFLICT DO NOTHING;
  `);
  rt = createPool({ host: "127.0.0.1", port, database: DB, user: RT_USER, password: RT_PW });
  rt.on("error", () => undefined);
}, 300_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  await rt?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("WP-DX3a kobling: den ekte main.ts startes som egen prosess", () => {
  it("B1 flagget PÅ: api-prosessens egen timer gir hendelsen avtrykk og treff", async () => {
    const id = await openIncident("boot-on-check");
    const api = await listening({ JARVIS_DIAGNOSTIC_INDEX_ENABLED: "true", JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS: "5000" });
    try {
      await waitFor(async () => (await matchOf(id)).length === 1, 60_000, "treffrad fra api-prosessen", api.getLog);
      const [match] = await matchOf(id);
      expect(match).toMatchObject({ outcome: "matched" });
      const print = (await admin.query("SELECT subject_ref, tenant_id, memory_space_id FROM fault_fingerprints WHERE fingerprint_id = $1", [match!.fingerprint_id])).rows;
      expect(print).toEqual([{ subject_ref: "boot-on-check", tenant_id: TENANT, memory_space_id: "business" }]);
      await waitFor(() => linesWith(api.getLog(), "diagnostic_index_run").length === 1, 10_000, "logglinjen", api.getLog);
      expect(linesWith(api.getLog(), "diagnostic_index_error")).toEqual([]);
      expect(linesWith(api.getLog(), "diagnostic_projection_failed")).toEqual([]);
    } finally {
      await killAndWait(api.child);
    }
  }, 300_000);

  it("B2 flagget usatt: ingen treffrad og ingen diagnostic_index-linje, selv med intervallet satt", async () => {
    const id = await openIncident("boot-off-check");
    const api = await listening({ JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS: "5000" });
    try {
      // Mer enn to intervaller: en feil påslått jobb ville ha kjørt.
      await new Promise((r) => setTimeout(r, 12_000));
      expect(await matchOf(id)).toEqual([]);
      expect(linesWith(api.getLog(), "diagnostic_index")).toEqual([]);
    } finally {
      await killAndWait(api.child);
    }
  }, 300_000);

  it("B3 flagget PÅ med for lavt intervall: oppstarten nektes (exit 1) med variabelnavnet i loggen, og api-et lytter aldri", async () => {
    const api = await spawnApi({ JARVIS_DIAGNOSTIC_INDEX_ENABLED: "true", JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS: "1000" });
    try {
      await waitFor(() => api.exited() !== undefined || api.getLog().includes("jarvis-api listening"), 150_000, "avslutning", api.getLog);
      expect(api.exited()).toBe(1);
      expect(linesWith(api.getLog(), "startup_failed")).toHaveLength(1);
      expect(linesWith(api.getLog(), "startup_failed")[0]).toContain("JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS ugyldig");
      expect(api.getLog()).not.toContain("jarvis-api listening");
    } finally {
      await killAndWait(api.child);
    }
  }, 300_000);
});
