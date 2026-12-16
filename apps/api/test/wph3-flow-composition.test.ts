import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ALL_CONTROL_CENTER_IDS } from "@jarvis/executive";
import { CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS } from "../src/control-center/shared.ts";
import { memoryDataLedgerId } from "../src/memory-data.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";
import { memoryWorld, seedMemoryWorld } from "./support/wph3-memory-world.ts";

/**
 * WP-H3 FLYTTEST (BUILDER_COMMON §7): den EKTE sammensetningen. `main.ts` (api) og `worker-main.ts` startes som egne prosesser (samme `node --experimental-transform-types`-kommando som i docker-compose) mot ekte Postgres med en
 * NOSUPERUSER-runtimerolle og H3-flaggene PÅ. Kun de EKSTERNE grensene er utenfor: ingen modelleverandør, ingen skytjeneste (dev-oppsett uten nøkler). Alt annet er ekte: grant (enhetsutfordring + signatur), eier-port, step-up,
 * Policy Gateway (klasse D, kill switch), ErasureService, eksportør, revisjon, worker-register og kontrollsentre.
 *
 * Flytene (fra EKTE inngang gjennom autorisasjon, persistens og revisjon til kontrollsenter-visningen):
 *  F1  hjerteslag fra begge prosessene når Drift-senteret (målt helse, bygg-id, «IKKE målt» for tilgjengelighet uten fullstendige bøtter);
 *  F2  eksport: eier -> JSON (struktur, proveniens, ingen hemmeligheter) -> revisjon -> Minne-senteret MÅLER eksporten, og skannerens fjerninger i api-prosessen når Sikkerhet-senteret via worker-registeret
 *      (med to eier-tenanter skrives den prosess-globale telleren til ÉN tenant: total = delta, ikke 2x);
 *  F3  slettplan -> avvist uten typet bekreftelse -> bekreftet sletting -> gjentakelse (replay) -> kvittering og revisjon -> Minne- og Personvern-senteret;
 *  F4  FEIL identitet/tenant nektes (annen person, annen tenants person, eier i en tenant som ikke er eierens, talekanal uten step-up, ingen grant, identitetsfelt) og NOE ENDRES (verken data eller revisjon av sletting);
 *  F5  kill switch via den EKTE eierruten stopper slettingen (policy_denied), og samme nøkkel virker når bryteren er av; en EKTE feil midt i slettingen gir `failed` (ingenting slettet), samme nøkkel + annet omfang er 409,
 *      og samme nøkkel + samme omfang gir en NY utførelse med riktig kvittering (D2);
 *  F6  worker-livssyklus: kontrollert stopp (stopped), ny instans (ok), hard drap (degradert i Drift-senteret); api-prosessen med policy-journal (db) og register PÅ venter på BEGGE nedstengingene ved SIGTERM (D1, mutant W03);
 *  F7  FLAGG AV (ikke eksakt `on`): ruten finnes ikke (404, identisk med en ukjent sti), Minne- og Personvern-senteret er uten H3-elementene, og ALLE andre sentre har samme seksjoner og elementer som med flagget PÅ;
 *  F8  ingen hemmelighet, innhold eller grant i noen av prosessenes logger;
 *  F9  grensende H2-flyt med H3-flaggene på (N6): Autoritet-senterets EGEN «Tilbakekall autonomi»-knapp -> `/executive/mutate` -> sletting og revisjon i samme transaksjon -> senteret uten bindingen; feil person/kanal nektes og bindingene står.
 * `Testet hermetisk` er ikke `VERIFIED i drift`: ekte leverandører og NAS-kjøring gjenstår (se runbooken).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OT = "tenant-flow-own";
const NT = "tenant-flow-nonown";
const FT = "tenant-flow-foreign";
const OWNER = "person-flow-owner";
const MEMBER = "person-flow-member";
const STRANGER = "person-flow-stranger";
const STRANGER2 = "person-flow-stranger2";
const RT_USER = "jarvis_flow_rt";
const RT_PASSWORD = "flow-runtime-pw-123456";
const BUILD = "h3flow";
const OWN_WORLD = memoryWorld(OT, OWNER, MEMBER);
const NONOWN_WORLD = memoryWorld(NT, OWNER, MEMBER);
const FOREIGN_WORLD = memoryWorld(FT, STRANGER, STRANGER2);

interface Subject { device_id: string; person_id: string; tenant_id: string; memory_space: string }
const S = {
  owner: { device_id: "dev-flow-owner", person_id: OWNER, tenant_id: OT, memory_space: "personal" },
  ownerNonOwn: { device_id: "dev-flow-owner-n", person_id: OWNER, tenant_id: NT, memory_space: "personal" },
  member: { device_id: "dev-flow-member", person_id: MEMBER, tenant_id: OT, memory_space: "personal" },
  stranger: { device_id: "dev-flow-stranger", person_id: STRANGER, tenant_id: FT, memory_space: "personal" }
} as const satisfies Record<string, Subject>;
const keys: Record<string, TestDeviceKey> = Object.fromEntries(Object.values(S).map((s) => [s.device_id, generateDeviceKey()]));

const CENTERS_ON = Object.fromEntries(Object.values(CONTROL_CENTER_FLAGS).map((flag) => [flag, "on"]));
const H3_FLAGS = { ...CENTERS_ON, [CONTROL_FEATURE_FLAGS.autonomyRevoke]: "on", JARVIS_WORKER_REGISTRY: "on", JARVIS_WORKER_REGISTRY_INTERVAL_MS: "1000", JARVIS_BUILD_SHA: BUILD };
const FLAGS_ON: Record<string, string> = { ...H3_FLAGS, [CONTROL_FEATURE_FLAGS.memoryErasure]: "on" };
/** Ikke eksakt `on`: den vanligste driftsfeilen (`true`) skal IKKE slå funksjonen på. */
const FLAGS_OFF: Record<string, string> = { ...H3_FLAGS, [CONTROL_FEATURE_FLAGS.memoryErasure]: "true" };

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
const procs: Proc[] = [];
const grants = new Map<string, string>();

class Proc {
  log = "";
  /** Tidspunkt for kontrollsenter-lesingene siste minutt (verktøyporten tillater 120/min per tenant og enhetsgrensen er 120/min: vi holder oss under 100). */
  readonly centerReads: number[] = [];
  constructor(readonly name: string, readonly child: ChildProcess, readonly url: string) {}
  get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
  /** Stopper prosessen med et signal og venter på at den er borte. */
  async stop(signal: NodeJS.Signals): Promise<void> {
    if (this.exited) return;
    await new Promise<void>((done) => {
      this.child.once("exit", () => done());
      this.child.kill(signal);
      setTimeout(() => this.child.kill("SIGKILL"), 8_000).unref();
    });
  }
}

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

function envFor(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: "jarvis_flow",
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: OT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow",
    ...extra
  };
}

async function start(name: string, file: "main.ts" | "worker-main.ts", flags: Record<string, string>, ready: string, apiPort?: number): Promise<Proc> {
  const cwd = await mkdtemp(join(tmpdir(), `jarvis-flow-${name}-`));
  const env = envFor({ ...flags, ...(apiPort !== undefined ? { JARVIS_API_PORT: String(apiPort) } : {}) });
  return new Promise<Proc>((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", file)], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const proc = new Proc(name, child, apiPort !== undefined ? `http://127.0.0.1:${apiPort}` : "");
    procs.push(proc);
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`${name}: timeout uten «${ready}»:\n${proc.log.slice(-2500)}`)); }, 150_000);
    let isReady = false;
    const onData = (buf: Buffer): void => {
      proc.log = (proc.log + buf.toString()).slice(-400_000);
      if (!isReady && proc.log.includes(ready)) {
        isReady = true;
        clearTimeout(timer);
        ok(proc);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      if (!isReady) { clearTimeout(timer); fail(new Error(`${name} avsluttet (exit ${code}) før «${ready}»:\n${proc.log.slice(-2500)}`)); }
    });
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Resp { status: number; body: Record<string, any> }
async function grantOf(url: string, who: Subject, channel: string): Promise<string> {
  const cacheKey = `${url}|${who.device_id}|${channel}`;
  const hit = grants.get(cacheKey);
  if (hit !== undefined) return hit;
  const token = await mintGrant(url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
  grants.set(cacheKey, token);
  return token;
}
async function post(proc: Proc, path: string, body: Record<string, unknown>, as: Subject | null = S.owner, channel = "web"): Promise<Resp> {
  const grant_token = as === null ? undefined : await grantOf(proc.url, as, channel);
  const res = await fetch(`${proc.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(grant_token !== undefined ? { grant_token } : {}), ...body }) });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try { parsed = text.length > 0 ? (JSON.parse(text) as Record<string, any>) : {}; } catch { parsed = { __raw: text }; }
  return { status: res.status, body: parsed };
}
interface Item { id: string; status: string; detail_no?: string; facts?: Record<string, any> }
interface Section { id: string; status: string; measured: boolean; items: Item[] }
interface Action { id: string; endpoint: string; body: Record<string, unknown>; requires_step_up: boolean; section_id?: string }
interface Report { center: string; status: string; sections: Section[]; actions: Action[] }
/** Leser ett kontrollsenter fra EKTE inngang. `null` = senteret er ikke koblet inn i denne sammensetningen (et ærlig `found: false`-svar, ikke en feil). */
async function centerOrNull(proc: Proc, id: string, as: Subject = S.owner): Promise<Report | null> {
  // Selvpålagt takt: aldri flere enn 100 lesinger per prosess per minutt (grensene er 120), slik at en lang polling ikke gir en falsk `rate_limited`.
  for (;;) {
    const now = Date.now();
    while (proc.centerReads.length > 0 && now - (proc.centerReads[0] as number) >= 60_000) proc.centerReads.shift();
    if (proc.centerReads.length < 100) break;
    await sleep(500);
  }
  proc.centerReads.push(Date.now());
  const r = await post(proc, "/control/center", { center: id }, as);
  if (r.status !== 200) throw new Error(`center ${id}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  const data = r.body["data"];
  if (data?.["found"] === false || data?.["report"] === undefined) return null;
  return data["report"] as Report;
}
async function center(proc: Proc, id: string, as: Subject = S.owner): Promise<Report> {
  const report = await centerOrNull(proc, id, as);
  if (report === null) throw new Error(`center ${id}: ikke koblet inn i ${proc.name}`);
  return report;
}
/* eslint-enable @typescript-eslint/no-explicit-any */
const itemOf = (report: Report, sectionId: string, itemId: string): Item | undefined => report.sections.find((s) => s.id === sectionId)?.items.find((i) => i.id === itemId);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs = 30_000, everyMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (err) { last = err; }
    await sleep(everyMs);
  }
  throw new Error(`timeout: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}
/** Venter høyst `timeoutMs` på at prosessen er borte (uten selv å sende noe signal). `true` = borte. */
async function goneWithin(proc: Proc, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!proc.exited && Date.now() < deadline) await sleep(50);
  return proc.exited;
}
const scalar = async (sql: string, params: unknown[] = []): Promise<number> => Number((await admin.query(sql, params)).rows[0]?.n ?? 0);
const items = (tenant: string, extra = ""): Promise<number> => scalar(`SELECT count(*) AS n FROM memory_items WHERE tenant_id = $1 ${extra}`, [tenant]);
const memoryAudits = async (tenant: string): Promise<Array<{ type: string; person_id: string; action: string; capability_class: string; decision: string }>> =>
  (await admin.query("SELECT type, person_id, action, capability_class, decision FROM audit_events WHERE tenant_id = $1 AND type LIKE 'memory_data.%' ORDER BY audit_id", [tenant])).rows;
const KEY = (n: string): string => `flow-key-${n}-0123456789`;
const registry = async (): Promise<Array<{ worker_id: string; role: string; status: string; build: string; beats: number }>> =>
  (await admin.query("SELECT worker_id, role, status, build, beats::int AS beats FROM worker_registry WHERE tenant_id = $1 ORDER BY started_at", [OT])).rows;

let api: Proc;
let worker1: Proc;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-flow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase("jarvis_flow");
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: "jarvis_flow", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  for (const t of [OT, NT, FT]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  for (const p of [OWNER, MEMBER, STRANGER, STRANGER2]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
  for (const [p, t, role] of [[OWNER, OT, "owner"], [MEMBER, OT, "member"], [OWNER, NT, "owner"], [STRANGER, FT, "member"], [STRANGER2, FT, "member"]] as const) {
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [p, t, role]);
  }
  await seedMemoryWorld(admin, OWN_WORLD);
  await seedMemoryWorld(admin, NONOWN_WORLD);
  await seedMemoryWorld(admin, FOREIGN_WORLD);
  for (const s of Object.values(S)) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [s.device_id, s.tenant_id, s.person_id, keys[s.device_id]?.publicKeyPem]);
  }
  api = await start("api-on", "main.ts", FLAGS_ON, "jarvis-api listening", await freePort());
  worker1 = await start("worker-1", "worker-main.ts", FLAGS_ON, "jarvis-worker started");
}, 420_000);

afterAll(async () => {
  for (const p of procs) await p.stop("SIGKILL");
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("F0: prosessene kommer opp med H3-flaggene PÅ", () => {
  it("api og worker starter uten oppstartsfeil, /health er 200, og ruten finnes (POST uten grant er 401, ikke 404)", async () => {
    for (const p of [api, worker1]) {
      expect(p.log, p.name).not.toContain("startup_failed");
      expect(p.log, p.name).not.toContain("ToolManifestViolationError");
      expect(p.log, p.name).not.toContain("worker_registry_startup_failed");
      expect(p.exited, p.name).toBe(false);
    }
    expect((await fetch(`${api.url}/health`)).status).toBe(200);
    expect((await post(api, "/owner/memory-data", { action: "export", scope: "tenant" }, null)).status).toBe(401);
    expect((await fetch(`${api.url}/owner/memory-data`)).status).toBe(404); // GET finnes aldri
  });
});

describe("F1: hjerteslag fra begge ekte inngangene når Drift-senteret", () => {
  it("api og worker skriver hver sitt hjerteslag (rolle, bygg, kjører) for eier-tenanten - og kun for den", async () => {
    const rows = await until("hjerteslag fra api og worker", async () => {
      const r = await registry();
      return r.some((x) => x.role === "api" && x.beats >= 2) && r.some((x) => x.role === "worker" && x.beats >= 2) ? r : undefined;
    });
    expect(rows.filter((r) => r.role === "api")).toHaveLength(1);
    expect(rows.filter((r) => r.role === "worker")).toHaveLength(1);
    for (const r of rows) expect(r).toMatchObject({ status: "running", build: BUILD });
    expect(await scalar("SELECT count(*) AS n FROM worker_registry WHERE tenant_id <> $1", [OT])).toBe(0);
  }, 60_000);

  it("Drift-senteret viser begge rollene som MÅLT «i orden» med bygg-id, tilgjengelighet er «IKKE målt ennå» (ingen prosent uten en fullført bøtte), og ledig disk er målt", async () => {
    const ops = await center(api, "operations");
    const heartbeats = ops.sections.find((s) => s.id === "worker_heartbeats");
    expect(heartbeats?.measured).toBe(true);
    for (const role of ["api", "worker"]) {
      const item = itemOf(ops, "worker_heartbeats", `role:${role}`);
      expect(item, role).toMatchObject({ status: "OK", facts: { role, health: "ok", build: BUILD } });
      expect(item?.facts?.["beats"], role).toBeGreaterThanOrEqual(1);
    }
    const all = ops.sections.flatMap((s) => s.items);
    const availability = all.filter((i) => i.id.startsWith("availability:"));
    expect(availability.length).toBeGreaterThanOrEqual(2);
    for (const a of availability) expect(a.facts?.["measured"], a.id).toBe(false);
    const disks = all.filter((i) => i.id.startsWith("disk:"));
    expect(disks.length).toBeGreaterThanOrEqual(1);
    for (const d of disks) expect(JSON.stringify(d)).not.toMatch(/"\/"|\/home|\/tmp|\/var/); // aldri en sti, kun etikett og tall
  });

  it("Agent- og Sikkerhet-senteret leser SAMME register: worker-helsen er målt i Agent-senteret, og Sikkerhet viser skannerens teller som MÅLT (0 til noe er fjernet)", async () => {
    const agent = await center(api, "agent");
    const workerItem = agent.sections.flatMap((s) => s.items).find((i) => i.facts?.["role"] === "worker" && i.facts?.["health"] !== undefined);
    expect(workerItem?.facts).toMatchObject({ role: "worker", health: "ok", build: BUILD });
    const security = await center(api, "security");
    // hjerteslagene finnes, så tellerne er MÅLT (et målt tall, ikke «IKKE målt»): hva som ble talt avgjøres av trafikken, ikke av testen
    for (const id of ["secret_scan", "cloud_screen"]) {
      const item = itemOf(security, "suspicious", id);
      expect(item, id).toMatchObject({ status: "OK", facts: { measured: true, method: "process_counter_flushed_by_heartbeat" } });
      expect(typeof item?.facts?.["total"], id).toBe("number");
    }
  });
});

describe("F2: eksport - fra ruten, gjennom eier-port og step-up, til revisjon og kontrollsentre", () => {
  it("eieren (signert enhet, kanal web) får strukturert eksport: kontraktversjon, proveniens-merker, kun egen tenant, ingen hemmeligheter, og revisjonen er skrevet", async () => {
    const before = await memoryAudits(OT);
    const res = await post(api, "/owner/memory-data", { action: "export", scope: "tenant" });
    expect(res.status).toBe(200);
    expect(res.body["ok"]).toBe(true);
    const data = res.body["data"];
    expect(data).toMatchObject({ contract_version: 1, kind: "jarvis.memory_export", scope: { type: "tenant", tenant_id: OT } });
    expect(data.totals.rows).toBeGreaterThan(8);
    for (const row of data.sections.memory_items.rows) expect(Object.keys(row.tags).sort()).toEqual(["memory_space", "person_id", "session_id", "source_id", "source_kind", "task_id", "tenant_id"]);
    const text = JSON.stringify(res.body);
    for (const leak of [FT, FOREIGN_WORLD.secrets.token, FOREIGN_WORLD.secrets.nested, OWN_WORLD.secrets.token, OWN_WORLD.secrets.nested, "Notat om hodepine"]) expect(text, leak).not.toContain(leak);
    expect(data.totals.redacted_values).toBeGreaterThanOrEqual(2);
    const after = await memoryAudits(OT);
    expect(after.length - before.length).toBe(1);
    expect(after.at(-1)).toMatchObject({ type: "memory_data.exported", person_id: OWNER, action: "export", capability_class: "A", decision: "ALLOW" });
  });

  it("Minne-senteret viser at inngangen er koblet (IKKE verifisert i drift) og MÅLER eksporten fra revisjonssporet", async () => {
    const memory = await center(api, "memory");
    expect(itemOf(memory, "erasure", "data_route")).toMatchObject({ status: "OK", facts: { wired: true, route: "/owner/memory-data", verified_in_operation: false } });
    expect(itemOf(memory, "erasure", "export_activity")?.facts).toMatchObject({ measured: true, source: "audit_events", exports: 1 });
    expect(itemOf(memory, "erasure", "erase_activity")?.facts).toMatchObject({ measured: true, requested: 0, completed: 0, failed: 0 });
  });

  it("skannerens fjerninger i API-PROSESSEN (eksporten redigerte hemmeligheter) når Sikkerhet-senteret via worker-registeret: MÅLT og talt per rolle", async () => {
    let last: unknown;
    let fact: NonNullable<Item["facts"]>;
    try {
      fact = await until("skannerteller i Sikkerhet-senteret", async () => {
        const f = itemOf(await center(api, "security"), "suspicious", "secret_scan")?.facts;
        last = f;
        return f?.["measured"] === true && Number(f["total"]) >= 2 ? f : undefined;
      }, 25_000, 1_000);
    } catch (err) {
      const rows = (await admin.query("SELECT kind, role, bucket_start, value FROM worker_measurements WHERE tenant_id = $1 AND kind IN ('secret_scan_redactions', 'cloud_screen_withheld') ORDER BY kind, role", [OT])).rows;
      throw new Error(`${(err as Error).message}; facts=${JSON.stringify(last)}; rows=${JSON.stringify(rows)}`);
    }
    expect(fact["by_role_api"]).toBeGreaterThanOrEqual(2);
    expect(fact["method"]).toBe("process_counter_flushed_by_heartbeat");
  }, 60_000);

  it("TO eier-tenanter (`JARVIS_OWNER_EXTRA_TENANTS`): hjerteslaget skrives for begge, men skannerens teller er prosess-global og skrives til ÉN tenant (den første, sortert): total = det eksporten fjernet (ikke 2x), ingenting hos den andre eier-tenanten eller en fremmed tenant, og Sikkerhet-senteret viser det samme (fiksrunde 1, D7/A-L3)", async () => {
    const [primary, secondary] = [OT, NT].sort() as [string, string];
    const asOwnerIn: Record<string, Subject> = { [OT]: S.owner, [NT]: S.ownerNonOwn };
    const counters = async (): Promise<Record<string, number>> => Object.fromEntries(
      ((await admin.query("SELECT tenant_id, sum(value)::float8 AS n FROM worker_measurements WHERE kind = 'secret_scan_redactions' AND role = 'api' GROUP BY tenant_id")).rows as Array<{ tenant_id: string; n: number }>).map((r) => [r.tenant_id, Number(r.n)])
    );
    const total = (c: Record<string, number>): number => Object.values(c).reduce((a, n) => a + n, 0);
    const known = new Set(((await admin.query("SELECT DISTINCT worker_id FROM worker_registry")).rows as Array<{ worker_id: string }>).map((r) => r.worker_id));
    const two = await start("api-two", "main.ts", { ...FLAGS_ON, JARVIS_OWNER_EXTRA_TENANTS: NT }, "jarvis-api listening", await freePort());
    const beats = await until("hjerteslag fra api-two for BEGGE eier-tenanter", async () => {
      const rows = ((await admin.query("SELECT worker_id, tenant_id, status FROM worker_registry WHERE role = 'api'")).rows as Array<{ worker_id: string; tenant_id: string; status: string }>).filter((r) => !known.has(r.worker_id));
      return rows.length === 2 ? rows : undefined;
    });
    expect(new Set(beats.map((r) => r.worker_id)).size).toBe(1);
    expect(beats.map((r) => r.tenant_id).sort()).toEqual([OT, NT].sort());
    for (const r of beats) expect(r.status).toBe("running");
    expect(await scalar("SELECT count(*) AS n FROM worker_registry WHERE tenant_id = $1", [FT])).toBe(0);
    await sleep(2_500); // en hel runde hjerteslag: alt som ble talt under oppstarten er flushet før utgangspunktet tas
    const before = await counters();
    const exported = await post(two, "/owner/memory-data", { action: "export", scope: "tenant" });
    expect(exported.status).toBe(200);
    const removed = Number(exported.body["data"].totals.redacted_values);
    expect(removed).toBeGreaterThanOrEqual(2);
    await until("tellerne er flushet av hjerteslaget", async () => (((await counters())[primary] ?? 0) - (before[primary] ?? 0) >= 2 ? true : undefined), 25_000, 500);
    await sleep(2_500); // to hjerteslag til: en kopi til den andre tenanten (den gamle feilen) ville ha kommet nå
    const after = await counters();
    const delta = (tenant: string): number => (after[tenant] ?? 0) - (before[tenant] ?? 0);
    expect(delta(primary), "telleren i primær-eiertenanten = det eksporten fjernet").toBe(removed);
    expect(delta(secondary), "ingen kopi til den andre eier-tenanten").toBe(0);
    expect(delta(FT), "ingenting hos en fremmed tenant").toBe(0);
    expect(Object.keys(after).every((t) => t === OT || t === NT), "kun eier-tenantene har tellerrader").toBe(true);
    expect(total(after) - total(before), "total = det som ble talt (ikke 2x)").toBe(delta(primary));
    // Sikkerhet-senteret (EKTE rute, eier i hver sin tenant) sier det samme: api-two sitt tall står i primær-eiertenanten, og den andre eier-tenanten viser kun det den hadde fra før (hos oss: fra den første api-prosessen, som har
    // den tenanten som sin primære) - ikke en eneste telling fra api-two
    const shown = async (tenant: string): Promise<NonNullable<Item["facts"]>> => {
      const facts = itemOf(await center(two, "security", asOwnerIn[tenant] as Subject), "suspicious", "secret_scan")?.facts;
      expect(facts, `secret_scan i ${tenant}`).toBeDefined();
      return facts as NonNullable<Item["facts"]>;
    };
    const inPrimary = await shown(primary);
    const inSecondary = await shown(secondary);
    for (const facts of [inPrimary, inSecondary]) expect(facts).toMatchObject({ measured: true, scope: "process_global_primary_owner_tenant" });
    expect(Number(inPrimary["by_role_api"] ?? 0)).toBe(after[primary] ?? 0);
    expect(Number(inSecondary["by_role_api"] ?? 0)).toBe(before[secondary] ?? 0);
    // en kontrollert stopp setter «stopping» for hver eier-tenant (ikke bare den første)
    await two.stop("SIGTERM");
    const stopped = (await admin.query("SELECT tenant_id, status FROM worker_registry WHERE worker_id = $1", [beats[0]?.worker_id])).rows as Array<{ tenant_id: string; status: string }>;
    expect(stopped.map((r) => r.tenant_id).sort()).toEqual([OT, NT].sort());
    for (const r of stopped) expect(r.status, r.tenant_id).toBe("stopping");
  }, 240_000);
});

describe("F3: slettplan, typet bekreftelse og bekreftet sletting (minneområdet «business»)", () => {
  let digest = "";

  it("slettplanen er en tørrkjøring: tellinger, det som beholdes og hvorfor, en digest - og ingenting endres", async () => {
    const before = { items: await items(OT), audits: (await memoryAudits(OT)).length, requests: await scalar("SELECT count(*) AS n FROM erasure_requests WHERE tenant_id = $1", [OT]) };
    const res = await post(api, "/owner/memory-data", { action: "erasure_plan", scope: "memory_space", space: "business" });
    expect(res.status).toBe(200);
    const plan = res.body["data"];
    expect(plan).toMatchObject({ writes: false, contract_version: 1, kind: "jarvis.erasure_plan", scope: { type: "memory_space", tenant_id: OT, memory_space: "business" } });
    expect(plan.deleted.map((d: { table: string }) => d.table)).toEqual(expect.arrayContaining(["memory_items", "decisions", "commitments", "deadlines"]));
    expect(plan.retained.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining(["append_only_evidence", "deletion_ledger", "backups"]));
    digest = plan.plan_digest as string;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await items(OT)).toBe(before.items);
    expect((await memoryAudits(OT)).length).toBe(before.audits);
    expect(await scalar("SELECT count(*) AS n FROM erasure_requests WHERE tenant_id = $1", [OT])).toBe(before.requests);
  });

  it("uten bekreftelse, med en blind `confirm: true` og med feil digest slettes ingenting (409 med planen)", async () => {
    const base = { action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("a") };
    const none = await post(api, "/owner/memory-data", base);
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({ error: "confirmation_required", data: { writes: false } });
    expect((await post(api, "/owner/memory-data", { ...base, confirm: true })).body).toMatchObject({ error: "confirmation_required" });
    expect((await post(api, "/owner/memory-data", { ...base, confirm: true, confirm_plan_digest: "0".repeat(64) })).body).toMatchObject({ error: "plan_changed" });
    expect(await items(OT, "AND space = 'business'")).toBe(1);
    expect((await memoryAudits(OT)).filter((a) => a.type.startsWith("memory_data.erase"))).toEqual([]);
  });

  it("bekreftet sletting: området er borte, det andre er urørt, kvittering og revisjon (intensjon før, utfall etter, klasse D) er skrevet - og en gjentakelse gir den lagrede kvitteringen", async () => {
    const personal = await items(OT, "AND space = 'personal'");
    const foreignItems = await items(FT);
    const done = await post(api, "/owner/memory-data", { action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("a"), confirm: true, confirm_plan_digest: digest });
    expect(done.status).toBe(200);
    expect(done.body["data"]).toMatchObject({ status: "completed", idempotent_replay: false, plan_digest: digest, scope: { type: "memory_space", tenant_id: OT, memory_space: "business" } });
    expect(await items(OT, "AND space = 'business'")).toBe(0);
    expect(await scalar("SELECT count(*) AS n FROM decisions WHERE tenant_id = $1", [OT])).toBe(0);
    expect(await items(OT, "AND space = 'personal'")).toBe(personal);
    expect(await items(FT)).toBe(foreignItems);
    expect(await scalar("SELECT count(*) AS n FROM erasure_requests WHERE tenant_id = $1 AND status = 'completed' AND request_id LIKE 'memdata-%'", [OT])).toBe(1);
    const trail = (await memoryAudits(OT)).filter((a) => a.type.startsWith("memory_data.erase"));
    expect(trail.map((a) => a.type)).toEqual(["memory_data.erase_requested", "memory_data.erase_completed"]);
    for (const a of trail) expect(a).toMatchObject({ person_id: OWNER, action: "erase", capability_class: "D", decision: "ALLOW" });
    const replay = await post(api, "/owner/memory-data", { action: "erase", scope: "memory_space", space: "business", idempotency_key: KEY("a") });
    expect(replay.status).toBe(200);
    expect(replay.body["data"]).toMatchObject({ status: "completed", idempotent_replay: true });
    expect((await memoryAudits(OT)).filter((a) => a.type.startsWith("memory_data.erase"))).toHaveLength(2);
  });

  it("kontrollsentrene viser utfallet: Minne MÅLER sletting (forespurt/fullført), Personvern viser at slette-inngangen er koblet (ikke lenger «ikke tilgjengelig»)", async () => {
    const memory = await center(api, "memory");
    expect(itemOf(memory, "erasure", "erase_activity")).toMatchObject({ status: "OK", facts: { measured: true, requested: 1, completed: 1, failed: 0, without_outcome: 0 } });
    const privacy = await center(api, "privacy");
    expect(itemOf(privacy, "deletion_evidence", "entry_point")).toMatchObject({ status: "OK", facts: { wired: true, route: "/owner/memory-data", verified_in_operation: false } });
  });
});

describe("F4: feil identitet og feil tenant nektes - og ingenting endres", () => {
  it("annen person i eierens tenant, annen tenants person og eieren i en tenant som IKKE er eierens: 403 owner_required for alle tre handlinger, med tool.denied-revisjon", async () => {
    const before = { own: await items(OT), foreign: await items(FT), requests: await scalar("SELECT count(*) AS n FROM erasure_requests WHERE request_id LIKE 'memdata-%'"), memAudits: (await memoryAudits(OT)).length + (await memoryAudits(FT)).length + (await memoryAudits(NT)).length };
    for (const who of [S.member, S.stranger, S.ownerNonOwn]) {
      for (const body of [
        { action: "export", scope: "tenant" }, { action: "erasure_plan", scope: "tenant" },
        { action: "erase", scope: "tenant", idempotency_key: KEY(`d-${who.person_id}`), confirm: true, confirm_plan_digest: "a".repeat(64) }, { action: "constructor" }
      ]) {
        const res = await post(api, "/owner/memory-data", body, who);
        expect(res.status, `${who.person_id}@${who.tenant_id} ${JSON.stringify(body)}`).toBe(403);
        expect(res.body, `${who.person_id}`).toMatchObject({ error: "owner_required" });
      }
    }
    expect({ own: await items(OT), foreign: await items(FT), requests: await scalar("SELECT count(*) AS n FROM erasure_requests WHERE request_id LIKE 'memdata-%'"), memAudits: (await memoryAudits(OT)).length + (await memoryAudits(FT)).length + (await memoryAudits(NT)).length }).toEqual(before);
    for (const [person, tenant] of [[MEMBER, OT], [STRANGER, FT], [OWNER, NT]] as const) {
      const denied = (await admin.query("SELECT action, reason FROM audit_events WHERE type = 'tool.denied' AND tool_id = 'memory_data' AND person_id = $1 AND tenant_id = $2 ORDER BY audit_id", [person, tenant])).rows;
      expect(denied.map((d: { action: string }) => d.action), `${person}@${tenant}`).toEqual(["export", "erasure_plan", "erase", "unknown"]);
    }
  });

  it("eieren uten step-up (talekanal), uten grant og med identitetsfelt i kroppen: 403 step_up_required, 401 og 400 - ingenting utføres", async () => {
    const before = { own: await items(OT), audits: (await memoryAudits(OT)).length };
    const voice = await post(api, "/owner/memory-data", { action: "erasure_plan", scope: "tenant" }, S.owner, "voice");
    expect(voice.status).toBe(403);
    expect(voice.body).toMatchObject({ error: "step_up_required", reason: "step_up_required:channel_voice_not_allowed" });
    expect((await post(api, "/owner/memory-data", { action: "export", scope: "tenant" }, null)).status).toBe(401);
    const forged = await post(api, "/owner/memory-data", { action: "export", scope: "tenant", tenant_id: FT });
    expect(forged.status).toBe(400);
    expect(forged.body["error"]).toBe("identity_field_forbidden");
    expect((await post(api, "/owner/memory-data", { action: "erase", scope: "tenant", person_id: STRANGER, idempotency_key: KEY("f") })).status).toBe(400);
    expect({ own: await items(OT), audits: (await memoryAudits(OT)).length }).toEqual(before);
  });
});

describe("F5: nektet og feilet sletting via den EKTE eierruten (kill switch = policy_denied; en ekte feil midt i slettingen = failed -> retry med samme nøkkel)", () => {
  it("aktivert kill switch: sletting nektes 403 policy_denied og ingenting slettes; når bryteren er av virker SAMME nøkkel", async () => {
    const plan = (await post(api, "/owner/memory-data", { action: "erasure_plan", scope: "memory_space", space: "project" })).body["data"];
    const body = { action: "erase", scope: "memory_space", space: "project", idempotency_key: KEY("k"), confirm: true, confirm_plan_digest: plan.plan_digest };
    const projectItems = await items(OT, "AND space = 'project'");
    expect(projectItems).toBe(1);
    const on = await post(api, "/executive/mutate", { action: "activate_kill_switch", parameters: { reason: "wph3 flyttest" } });
    expect(on.status).toBe(200);
    try {
      const denied = await post(api, "/owner/memory-data", body);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ error: "policy_denied" });
      expect(await items(OT, "AND space = 'project'")).toBe(projectItems);
      const failedAudit = (await memoryAudits(OT)).filter((a) => a.type === "memory_data.erase_failed");
      expect(failedAudit).toHaveLength(1);
    } finally {
      const off = await post(api, "/executive/mutate", { action: "deactivate_kill_switch", parameters: {} });
      expect(off.status).toBe(200);
    }
    const ok = await post(api, "/owner/memory-data", body);
    expect(ok.status).toBe(200);
    expect(ok.body["data"]).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(await items(OT, "AND space = 'project'")).toBe(0);
    const memory = await center(api, "memory");
    // fra revisjonssporet: forespurt 3 (business + to forsøk på project), fullført 2, ett feilet forsøk - som SENERE ble fullført med SAMME nøkkel og derfor ikke lenger teller som åpen feil (D10e: «OK» betyr ingen uløste feil,
    // ikke ingen feil noen gang; det løste forsøket står som `failed_resolved`, så tallet er fortsatt synlig i faktaene)
    expect(itemOf(memory, "erasure", "erase_activity")).toMatchObject({ status: "OK", facts: { measured: true, requested: 3, completed: 2, failed: 0, failed_resolved: 1, without_outcome: 0 } });
  });

  it("en EKTE feil midt i slettingen (databasen avviser radsletting): 500 `erasure_failed`, `failed`-kvittering og INGENTING slettet - samme nøkkel for et ANNET omfang er 409, og samme nøkkel + samme omfang etter at feilen er borte gir en NY utførelse med riktig kvittering (feiltekst nullstilt), så en lagret replay (fiksrunde 1, D2: A-M2, A-L1, B-1, B-2)", async () => {
    const SPACE = "health";
    const key = KEY("retry");
    const ledger = memoryDataLedgerId(OT, key);
    const planDigest = async (space: string): Promise<string> => (await post(api, "/owner/memory-data", { action: "erasure_plan", scope: "memory_space", space })).body["data"].plan_digest as string;
    const erase = (space: string, digest?: string): Promise<Resp> =>
      post(api, "/owner/memory-data", { action: "erase", scope: "memory_space", space, idempotency_key: key, ...(digest !== undefined ? { confirm: true, confirm_plan_digest: digest } : {}) });
    const receipt = async (): Promise<{ status: string; error: string | null; scope_summary: Record<string, unknown>; record_counts: Record<string, number>; completed_at: string | null } | undefined> =>
      (await admin.query("SELECT status, error, scope_summary, record_counts, completed_at FROM erasure_requests WHERE tenant_id = $1 AND request_id = $2", [OT, ledger])).rows[0];
    const trail = async (): Promise<string[]> =>
      ((await admin.query("SELECT type FROM audit_events WHERE tenant_id = $1 AND type LIKE 'memory_data.erase%' AND payload ->> 'ledger_id' = $2 ORDER BY audit_id", [OT, ledger])).rows as Array<{ type: string }>).map((r) => r.type);
    const activity = async (): Promise<NonNullable<Item["facts"]>> => (itemOf(await center(api, "memory"), "erasure", "erase_activity")?.facts ?? {}) as NonNullable<Item["facts"]>;
    const digest = await planDigest(SPACE);
    const homeDigest = await planDigest("home");
    const healthBefore = await items(OT, `AND space = '${SPACE}'`);
    const personalBefore = await items(OT, "AND space = 'personal'");
    expect(healthBefore).toBe(1);
    const activityBefore = await activity();
    // Feilen er EKTE: en databasetrigger som avviser radslettingen (unntaksteksten bærer en hemmelighet, som aldri skal ut i kvittering, revisjon eller logg). Den fjernes igjen i `finally`.
    await admin.query("CREATE TABLE flow_fail_flag (tenant_id text PRIMARY KEY)");
    await admin.query(
      `CREATE FUNCTION flow_boom() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $fn$ BEGIN
         IF EXISTS (SELECT 1 FROM flow_fail_flag WHERE tenant_id = OLD.tenant_id) THEN RAISE EXCEPTION 'intern feil med nokkel %', '${OWN_WORLD.secrets.token}'; END IF; RETURN OLD; END $fn$`
    );
    await admin.query("CREATE TRIGGER flow_boom BEFORE DELETE ON memory_items FOR EACH ROW EXECUTE FUNCTION flow_boom()");
    await admin.query("INSERT INTO flow_fail_flag (tenant_id) VALUES ($1)", [OT]);
    try {
      // 1) selve feilen: 500, `failed`-kvittering med en redigert feiltekst, ingenting slettet, revisjon requested + failed
      const failed = await erase(SPACE, digest);
      expect(failed.status).toBe(500);
      expect(failed.body).toMatchObject({ error: "erasure_failed" });
      expect(JSON.stringify(failed.body)).not.toContain(OWN_WORLD.secrets.token);
      expect(await items(OT, `AND space = '${SPACE}'`)).toBe(healthBefore);
      const failedReceipt = await receipt();
      expect(failedReceipt).toMatchObject({ status: "failed", scope_summary: { type: "memory_space", tenant_id: OT, memory_space_id: SPACE } });
      expect(failedReceipt?.error ?? "").not.toBe("");
      expect(failedReceipt?.error ?? "").not.toContain(OWN_WORLD.secrets.token);
      expect(await trail()).toEqual(["memory_data.erase_requested", "memory_data.erase_failed"]);
      // 2) samme nøkkel, ANNET omfang (også etter en feilet kvittering): 409, ingenting utføres, kvitteringen står urørt og ingen ny intensjon revideres
      const other = await erase("home", homeDigest);
      expect(other.status).toBe(409);
      expect(other.body).toMatchObject({ error: "idempotency_key_scope_mismatch" });
      expect(await receipt()).toEqual(failedReceipt);
      expect(await trail()).toEqual(["memory_data.erase_requested", "memory_data.erase_failed"]);
      expect(await items(OT, `AND space = '${SPACE}'`)).toBe(healthBefore);
      // 3) feilen er borte: SAMME nøkkel + SAMME omfang = en NY utførelse (ikke et svar på den gamle feilen) med riktig kvittering
      await admin.query("DELETE FROM flow_fail_flag WHERE tenant_id = $1", [OT]);
      const retried = await erase(SPACE, digest);
      expect(retried.status).toBe(200);
      expect(retried.body["data"]).toMatchObject({ status: "completed", idempotent_replay: false, plan_digest: digest, rows_deleted: 1, scope: { type: "memory_space", tenant_id: OT, memory_space: SPACE } });
      expect(retried.body["data"].record_counts).toMatchObject({ memory_items: 1 });
      expect(await items(OT, `AND space = '${SPACE}'`)).toBe(0);
      expect(await items(OT, "AND space = 'personal'")).toBe(personalBefore);
      const done = await receipt();
      expect(done).toMatchObject({ status: "completed", error: null, record_counts: { memory_items: 1 } });
      expect(done?.completed_at).not.toBeNull();
      expect(await trail()).toEqual(["memory_data.erase_requested", "memory_data.erase_failed", "memory_data.erase_requested", "memory_data.erase_completed"]);
      // 4) og en gjentakelse etter den fullførte utførelsen gir den lagrede kvitteringen uten ny sletting eller ny revisjon
      const replay = await erase(SPACE);
      expect(replay.status).toBe(200);
      expect(replay.body["data"]).toMatchObject({ status: "completed", idempotent_replay: true, rows_deleted: 1 });
      expect(await trail()).toHaveLength(4);
      expect(await receipt()).toEqual(done);
    } finally {
      await admin.query("DROP TRIGGER IF EXISTS flow_boom ON memory_items");
      await admin.query("DROP FUNCTION IF EXISTS flow_boom()");
      await admin.query("DROP TABLE IF EXISTS flow_fail_flag");
    }
    // Minne-senteret måler den samme historien fra revisjonssporet: to forespørsler, én fullført, den feilede er LØST (ikke en åpen feil)
    const activityAfter = await activity();
    const grew = (name: string): number => Number(activityAfter[name]) - Number(activityBefore[name]);
    expect({ requested: grew("requested"), completed: grew("completed"), failed: Number(activityAfter["failed"]), failed_resolved: grew("failed_resolved"), without_outcome: Number(activityAfter["without_outcome"]) }).toEqual({ requested: 2, completed: 1, failed: 0, failed_resolved: 1, without_outcome: 0 });
  }, 120_000);
});

describe("F9: N6 (grensende H2-flyt med H3-flaggene på): Autoritet-senterets egen knapp tilbakekaller en autonomi-binding atomisk med revisjonen", () => {
  const DOMAIN = "flowdomene";
  const OTHER = "flowannet";
  const bind = (tenant: string, person: string, domain: string): Promise<unknown> => admin.query(
    `INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, tool_id, action, parameters, enabled, actor_person_id) VALUES ($1, 'personal', $2, 'business', 'create_followup', '{"kanal":"web"}'::jsonb, true, $3)`, [tenant, domain, person]);
  const bindings = async (tenant: string): Promise<string[]> => ((await admin.query("SELECT domain FROM situation_autonomy_policies WHERE tenant_id = $1 ORDER BY domain", [tenant])).rows as Array<{ domain: string }>).map((r) => r.domain);
  const autonomyAudit = async (): Promise<Array<{ audit_id: string; type: string; payload: Record<string, unknown> }>> =>
    (await admin.query("SELECT audit_id, type, payload FROM audit_events WHERE tenant_id = $1 AND (type LIKE 'autonomy_binding.%' OR (type = 'tool.executed' AND action = 'clear_autonomy_policy')) ORDER BY audit_id", [OT])).rows as never;
  const buttonOf = (report: Report, domain: string): Action | undefined => report.actions.find((a) => a.id === `authority.revoke_autonomy:personal:${domain}`);

  it("feil person og talekanal nektes og bindingene står; eieren ser bindingen og knappen i Autoritet-senteret", async () => {
    await bind(OT, OWNER, DOMAIN);
    await bind(OT, OWNER, OTHER);
    await bind(FT, STRANGER, DOMAIN); // samme domenenavn i en ANNEN tenant skal aldri røres
    const report = await center(api, "authority");
    const section = report.sections.find((x) => x.id === "autonomy");
    expect(section?.items.length).toBeGreaterThanOrEqual(2);
    const button = buttonOf(report, DOMAIN);
    expect(button, "knappen står i senteret").toMatchObject({ endpoint: "/executive/mutate", body: { action: "revoke_autonomy_binding", parameters: { domain: DOMAIN } }, requires_step_up: true });
    const before = { own: await bindings(OT), foreign: await bindings(FT), audit: (await autonomyAudit()).length };
    // en annen person i eierens tenant (ikke eier): nektet av verktøyets eier-port, ingenting slettes
    const member = await post(api, "/executive/mutate", button?.body ?? {}, S.member);
    expect(member.status).toBe(403);
    // eieren fra talekanal: step-up nektet FØR verktøyet nås
    const voice = await post(api, "/executive/mutate", button?.body ?? {}, S.owner, "voice");
    expect(voice.status).toBe(403);
    expect(voice.body["error"]).toBe("step_up_required");
    expect({ own: await bindings(OT), foreign: await bindings(FT) }).toEqual({ own: before.own, foreign: before.foreign });
    expect((await autonomyAudit()).filter((a) => a.type === "autonomy_binding.revoked")).toEqual([]);
  });

  it("knappens egen rute og kropp (som nettflaten sender den) tilbakekaller bindingen: raden er borte, `revoked`-raden står mellom `revoke_requested` og den nøstede `tool.executed`, og senteret viser den ikke lenger", async () => {
    const report = await center(api, "authority");
    const button = buttonOf(report, DOMAIN);
    expect(button).toBeDefined();
    const pressed = await post(api, button?.endpoint ?? "", button?.body ?? {});
    expect(pressed.status).toBe(200);
    expect(pressed.body).toMatchObject({ ok: true, data: { removed: true, domain: DOMAIN } });
    expect(await bindings(OT)).toEqual([OTHER]);
    expect(await bindings(FT)).toEqual([DOMAIN]);
    const trail = await autonomyAudit();
    const requested = trail.find((a) => a.type === "autonomy_binding.revoke_requested");
    const revoked = trail.find((a) => a.type === "autonomy_binding.revoked");
    const nested = trail.find((a) => a.type === "tool.executed");
    expect(requested && revoked && nested).toBeTruthy();
    expect(Number(requested?.audit_id)).toBeLessThan(Number(revoked?.audit_id));
    expect(Number(revoked?.audit_id)).toBeLessThan(Number(nested?.audit_id));
    expect(revoked?.payload).toMatchObject({ domain: DOMAIN, memory_space: "personal", removed_count: 1 });
    expect(JSON.stringify(trail)).not.toContain(FT);
    const after = await center(api, "authority");
    expect(buttonOf(after, DOMAIN)).toBeUndefined();
    expect(buttonOf(after, OTHER)).toBeDefined();
  });
});

describe("F6: worker-livssyklus i Drift-senteret (kontrollert stopp, ny instans, hard drap) og api-prosessens samlede nedstenging (register + policy-journal)", () => {
  it("kontrollert stopp (SIGTERM): raden står som «stopping» og senteret viser rollen som stoppet (ikke som i orden)", async () => {
    await worker1.stop("SIGTERM");
    const row = await until("worker-rad med stopping", async () => (await registry()).find((r) => r.role === "worker" && r.status === "stopping"));
    expect(row.build).toBe(BUILD);
    const ops = await center(api, "operations");
    expect(itemOf(ops, "worker_heartbeats", "role:worker")?.facts?.["health"]).toBe("stopped");
    expect(itemOf(ops, "worker_heartbeats", "role:api")?.facts?.["health"]).toBe("ok");
  }, 60_000);

  it("en NY worker-instans gir rollen «i orden» igjen (helsen følger den nyeste instansen), og en HARD drap (SIGKILL) blir synlig som degradert/stale når hjerteslagene uteblir", async () => {
    const worker2 = await start("worker-2", "worker-main.ts", FLAGS_ON, "jarvis-worker started");
    await until("ny worker er i orden", async () => {
      const f = itemOf(await center(api, "operations"), "worker_heartbeats", "role:worker")?.facts;
      return f?.["health"] === "ok" && f["worker_id"] !== undefined ? f : undefined;
    });
    expect((await registry()).filter((r) => r.role === "worker")).toHaveLength(2);
    await worker2.stop("SIGKILL");
    const f = await until("rollen worker er ikke lenger i orden etter hard drap", async () => {
      const ops = await center(api, "operations");
      const item = itemOf(ops, "worker_heartbeats", "role:worker");
      return item !== undefined && item.facts?.["health"] !== "ok" ? item : undefined;
    }, 45_000, 1_000);
    expect(["degraded", "stale"]).toContain(f.facts?.["health"]);
    expect(f.status).not.toBe("OK");
    expect(itemOf(await center(api, "operations"), "worker_heartbeats", "role:api")?.facts?.["health"]).toBe("ok");
  }, 150_000);

  it("api-prosessen med policy-journal (`db`) OG register PÅ: SIGTERM venter på BEGGE nedstengingene - registerraden står som «stopping», hele journalkøen er skrevet selv om databasen holdt den igjen, og prosessen avslutter først etterpå med SIGTERM-status (fiksrunde 1, D1/A-M1; mutant W03)", async () => {
    const known = new Set((await registry()).map((r) => r.worker_id));
    const sinkApi = await start("api-sink", "main.ts", { ...FLAGS_ON, JARVIS_POLICY_AUDIT_SINK: "db" }, "jarvis-api listening", await freePort());
    expect(sinkApi.log).toContain("policy_audit_sink_enabled");
    const mine = await until("hjerteslag fra api-sink", async () => (await registry()).find((r) => r.role === "api" && !known.has(r.worker_id) && r.beats >= 2));
    // Hver lesing av et kontrollsenter går gjennom verktøyporten og dermed Policy Gateway (`executive.get_control_center`): én policy-avgjørelse per kall, og kun DENNE prosessen har journalen på.
    const decisions = (): Promise<number> => scalar("SELECT count(*) AS n FROM policy_decisions WHERE tenant_id = $1 AND tool_id = 'executive' AND action = 'get_control_center'", [OT]);
    const readOnce = async (): Promise<void> => { await center(sinkApi, "operations"); };
    // forutsetning: journalen virker i denne prosessen (en lesing gir en varig policy-avgjørelse innen et halvt sekund + flush)
    await readOnce();
    try {
      await until("første policy-avgjørelse er skrevet til policy_decisions", async () => ((await decisions()) >= 1 ? true : undefined), 15_000, 250);
    } catch (err) {
      const seen = (await admin.query("SELECT tenant_id, tool_id, action, decision, capability_class, count(*)::int AS n FROM policy_decisions GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3")).rows;
      throw new Error(`${(err as Error).message}; policy_decisions=${JSON.stringify(seen)}; logg=${sinkApi.log.slice(-800)}`);
    }
    await sleep(1_200); // alt som lå i køen etter oppvarmingen er skrevet før utgangspunktet tas
    const base = await decisions();
    const locker = await admin.connect();
    let locked = false;
    let sentAt = 0;
    try {
      // Databasen holder journalen igjen: ingen skriving til `policy_decisions` får gå gjennom før låsen slippes (selve lesingene svarer likevel: journalen blokkerer aldri en avgjørelse)
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE policy_decisions IN ACCESS EXCLUSIVE MODE");
      locked = true;
      for (let i = 0; i < 3; i += 1) await readOnce();
      await until("journalens INSERT står og venter på låsen", async () => (await scalar("SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ~ '^\\s*INSERT INTO policy_decisions'")) >= 1 ? true : undefined, 15_000, 100);
      sentAt = Date.now();
      sinkApi.child.kill("SIGTERM");
      // registeret er raskt ferdig («stopping») - men prosessen skal LEVE videre så lenge journalen ikke er ferdig (den gamle feilen: den raskeste draineren sendte signalet på nytt og drepte prosessen)
      const stopping = await until("registerraden står som stopping", async () => (await registry()).find((r) => r.worker_id === mine.worker_id && r.status === "stopping"), 2_000, 100);
      expect(stopping.role).toBe("api");
      await sleep(600);
      expect(sinkApi.exited, "prosessen lever mens journalkøen er holdt igjen").toBe(false);
      expect(Date.now() - sentAt, "låsen slippes innenfor journalens egen frist (3 s)").toBeLessThan(2_400);
      await locker.query("COMMIT");
      locked = false;
    } finally {
      if (locked) await locker.query("ROLLBACK").catch(() => undefined);
      locker.release();
    }
    expect(await goneWithin(sinkApi, 8_000), "prosessen avslutter etter at journalen er skrevet").toBe(true);
    expect(sinkApi.child.signalCode).toBe("SIGTERM");
    expect(sinkApi.log).not.toContain("policy_audit_drain_kill_failed");
    expect(await decisions(), "alle tre avgjørelsene som ble holdt igjen av låsen er skrevet").toBeGreaterThanOrEqual(base + 3);
    expect((await registry()).find((r) => r.worker_id === mine.worker_id)).toMatchObject({ role: "api", status: "stopping" });
  }, 240_000);
});

describe("F7: flagg AV (ikke eksakt `on`) - ruten finnes ikke og alt annet er som før", () => {
  let off: Proc;
  const structure = (report: Report): Array<[string, string[]]> => report.sections.map((s): [string, string[]] => [s.id, s.items.map((i) => i.id).filter((id) => !id.startsWith("lingering:")).sort()]);

  it("med `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=true` starter api normalt, men POST /owner/memory-data er 404 - også for eierens gyldige signerte grant - identisk med en ukjent sti", async () => {
    off = await start("api-off", "main.ts", FLAGS_OFF, "jarvis-api listening", await freePort());
    expect((await fetch(`${off.url}/health`)).status).toBe(200);
    const before = (await memoryAudits(OT)).length;
    for (const action of ["export", "erasure_plan", "erase"]) {
      const res = await post(off, "/owner/memory-data", { action, scope: "tenant", ...(action === "erase" ? { idempotency_key: KEY("o"), confirm: true } : {}) });
      expect(res.status, action).toBe(404);
    }
    const real = await post(off, "/owner/memory-data", { action: "export", scope: "tenant" });
    const unknown = await post(off, "/owner/memory-data-finnes-ikke", { action: "export", scope: "tenant" });
    const bare = (b: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(b).filter(([k]) => k !== "request_id"));
    expect(bare(real.body)).toEqual(bare(unknown.body));
    expect((await memoryAudits(OT)).length).toBe(before);
    expect(off.log).not.toContain("startup_failed");
  }, 200_000);

  it("Minne- og Personvern-senteret er UTEN H3-elementene (den gamle «ikke tilgjengelig»-teksten og uten bruksmåling)", async () => {
    const memory = await center(off, "memory");
    const erasure = memory.sections.find((s) => s.id === "erasure");
    expect(erasure).toBeDefined();
    for (const id of ["data_route", "export_activity", "erase_activity"]) expect(itemOf(memory, "erasure", id), id).toBeUndefined();
    expect(JSON.stringify(erasure)).toContain("finnes ikke som app-rute ennå");
    const privacy = await center(off, "privacy");
    expect(itemOf(privacy, "deletion_evidence", "entry_point")).toMatchObject({ status: "WARN", facts: { wired: false } });
  });

  it("ALLE sentre har nøyaktig de samme seksjonene og elementene med flagget AV som PÅ (kun Minne og Personvern skiller seg, og kun i H3-elementene), og et ikke-koblet senter er ikke-koblet i begge", async () => {
    expect(ALL_CONTROL_CENTER_IDS.length).toBeGreaterThanOrEqual(11);
    const wired: string[] = [];
    for (const id of ALL_CONTROL_CENTER_IDS) {
      const onReport = await centerOrNull(api, id);
      const offReport = await centerOrNull(off, id);
      expect(onReport === null, `${id}: koblet i begge eller ingen`).toBe(offReport === null);
      if (onReport === null || offReport === null) continue;
      wired.push(id);
      if (id === "memory" || id === "privacy") {
        const strip = (s: Array<[string, string[]]>): Array<[string, string[]]> => s.map(([sid, itemIds]) => [sid, itemIds.filter((i) => !["data_route", "export_activity", "erase_activity"].includes(i))]);
        expect(strip(structure(onReport)), id).toEqual(strip(structure(offReport)));
      } else {
        expect(structure(onReport), id).toEqual(structure(offReport));
      }
    }
    expect(wired).toEqual(expect.arrayContaining(["memory", "privacy", "operations", "agent", "security"]));
  });

  it("en eksisterende rute (`/executive/mutate` med et ukjent navn) svarer likt med flagget AV og PÅ: H3 endrer ingen annen flate", async () => {
    const bare = (b: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(b).filter(([k]) => k !== "request_id"));
    const onRes = await post(api, "/executive/mutate", { action: "finnes_ikke", parameters: {} });
    const offRes = await post(off, "/executive/mutate", { action: "finnes_ikke", parameters: {} });
    expect(onRes.status).toBe(400);
    expect(offRes.status).toBe(400);
    expect(bare(onRes.body)).toEqual(bare(offRes.body));
  });
});

describe("F8: ingen hemmelighet, innhold eller grant i noen prosess-logg", () => {
  it("api og worker (begge sammensetninger) har aldri skrevet de seedede hemmelighetene, minneinnholdet eller et grant til loggen", () => {
    const secrets = [OWN_WORLD.secrets.token, OWN_WORLD.secrets.nested, FOREIGN_WORLD.secrets.token, FOREIGN_WORLD.secrets.nested, "Eieren liker svart kaffe", "Leveranse i mars", "Notat om hodepine", "Hei fra eieren", "Velg løsning A"];
    for (const proc of procs) {
      for (const secret of secrets) expect(proc.log, `${proc.name}: ${secret.slice(0, 12)}`).not.toContain(secret);
      for (const token of grants.values()) expect(proc.log, `${proc.name}: grant`).not.toContain(token);
      expect(proc.log, proc.name).not.toMatch(/private_key|BEGIN [A-Z ]*PRIVATE KEY/);
    }
  });
});
