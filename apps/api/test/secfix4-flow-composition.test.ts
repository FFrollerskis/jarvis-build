import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-SECFIX4 FLYTTEST (BUILDER_COMMON §7): den EKTE sammensetningen. `main.ts` startes som egen prosess (samme `node --experimental-transform-types`-kommando som i docker-compose) mot ekte Postgres med en NOSUPERUSER-runtimerolle.
 * Kun de EKSTERNE grensene er utenfor (ingen leverandørnøkler, ingen modell, ingen enhet): alt annet er ekte - grant (enhetsutfordring + signatur), eier-port, step-up, Policy Gateway, den DURABLE kill switchen, revisjon,
 * `/vision/*`-rutene, DailyScheduler (`scheduler_state`) og leverandørsynkene (stripe/vipps leser ekte `payment_intents`-rader).
 *
 * Flytene:
 *  F1  bremsen AV (prosess A): grunnlinjen. Leverandørsynkene FORSØKER (positiv kontroll: `stripe_payment_sync_failed`/`vipps_payment_sync_failed` finnes - uten nøkler feiler forsøket, men det ER forsøket bremsen skal hindre), ingen
 *      hopp-logg, og vision-svarene har INGEN `kill_switch`-nøkkel (flagg-av/bremse-av er identisk med main).
 *  F2  eieren slår bremsen PÅ gjennom den EKTE eierruten (`/executive/mutate`): effekt-ruten avvises 503 `effect_blocked` FØR noe skrives (ingen rad i køen, enhetens hentepunkt frosset, ingenting ved enhetens oppsamling), revisjon
 *      (`tool.denied`/DENY) er skrevet, konfig-ruten virker men bærer `kill_switch: active`, stopp- og lese-ruter virker, autentisering (`/session/authorize`) virker, og den KJØRENDE executive-drain-intervallen hopper over.
 *  F3  bremsen AV igjen: samme (frosne) oppdrag leveres, en ny forespørsel virker, markøren er borte - ingenting måtte startes på nytt (bremsen leses per forespørsel).
 *  F4  planlagte løp (prosess B startes med bremsen ALLEREDE på, rad i `owner_control_state`): alle sju daglige effektjobber hopper over med logg `sweep_skipped_kill_switch`, INGEN leverandørforsøk, betalingene er urørt og
 *      dagen er bokført som fullført uten feil (samme konvensjon som `sweep_skipped_owner_pause`).
 *  F5  koblingen mot registeret: jobbene flyttesten forventer er `effect` i `config/security/kill-switch-routes.json`.
 * `Testet hermetisk` er ikke `VERIFIED i drift`: ekte leverandører, enheter og NAS-kjøring gjenstår (se runbooken).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTER_PATH = resolve(API_DIR, "..", "..", "config", "security", "kill-switch-routes.json");
const TENANT = "tenant-sfx4-flow";
const OWNER = "person-sfx4-owner";
const DB_NAME = "jarvis_sfx4flow";
const RT_USER = "jarvis_sfx4_rt";
const RT_PASSWORD = "sfx4-runtime-pw-123456";
const WEB = { device_id: "dev-sfx4-web", person_id: OWNER, tenant_id: TENANT, memory_space: "home" } as const;
const PHONE = { device_id: "dev-sfx4-phone", person_id: OWNER, tenant_id: TENANT, memory_space: "home" } as const;
const DEVICES = [WEB, PHONE] as const;
/** De sju DAGLIGE effektjobbene som er registrert uten ekstra konfigurasjon (evolution-radar krever kilder, boot-kicken en ekstern embedding-modell: dekket av vaktene og enhetstestene). */
const DAILY_EFFECT_JOBS = ["stripe-payment-sync", "vipps-payment-sync", "neonomics-sweep", "wallester-sweep", "finance-reconcile-sweep", "memory-retention-sweep", "memory-reembed-sweep"] as const;
const HOUR_ENVS: Record<string, string> = {
  JARVIS_STRIPE_SYNC_HOUR: "0", JARVIS_VIPPS_SYNC_HOUR: "0", JARVIS_NEONOMICS_SYNC_HOUR: "0", JARVIS_WALLESTER_SYNC_HOUR: "0",
  JARVIS_FINANCE_RECONCILE_HOUR: "0", JARVIS_MEMORY_RETENTION_SWEEP_HOUR: "0", JARVIS_MEMORY_REEMBED_SWEEP_HOUR: "0"
};
const BASE_FLAGS: Record<string, string> = { ...HOUR_ENVS, JARVIS_VISION_ENABLED: "on", JARVIS_API_DRAINS_EXECUTIVE: "true" };
const keys: Record<string, TestDeviceKey> = Object.fromEntries(DEVICES.map((d) => [d.device_id, generateDeviceKey()]));

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
const procs: Proc[] = [];
const grants = new Map<string, { token: string; at: number }>();

class Proc {
  log = "";
  constructor(readonly name: string, readonly child: ChildProcess, readonly url: string) {}
  get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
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
    JARVIS_ENV: "dev", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB_NAME,
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow",
    ...extra
  };
}

async function startApi(name: string, flags: Record<string, string>): Promise<Proc> {
  const apiPort = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), `jarvis-sfx4-${name}-`));
  const env = envFor({ ...flags, JARVIS_API_PORT: String(apiPort) });
  const ready = "jarvis-api listening";
  return new Promise<Proc>((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const proc = new Proc(name, child, `http://127.0.0.1:${apiPort}`);
    procs.push(proc);
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`${name}: timeout uten «${ready}»:\n${proc.log.slice(-2500)}`)); }, 150_000);
    let isReady = false;
    const onData = (buf: Buffer): void => {
      proc.log = (proc.log + buf.toString()).slice(-600_000);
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
type Subject = { device_id: string; person_id: string; tenant_id: string; memory_space: string };
const GRANT_MAX_AGE_MS = 4 * 60_000;
async function grantOf(url: string, who: Subject, channel: string): Promise<string> {
  const cacheKey = `${url}|${who.device_id}|${channel}`;
  const hit = grants.get(cacheKey);
  if (hit !== undefined && Date.now() - hit.at < GRANT_MAX_AGE_MS) return hit.token;
  const token = await mintGrant(url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
  grants.set(cacheKey, { token, at: Date.now() });
  return token;
}
async function post(proc: Proc, path: string, body: Record<string, unknown>, as: Subject | null = WEB, channel = "web"): Promise<Resp> {
  const grant_token = as === null ? undefined : await grantOf(proc.url, as, channel);
  const res = await fetch(`${proc.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(grant_token !== undefined ? { grant_token } : {}), ...body }) });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try { parsed = text.length > 0 ? (JSON.parse(text) as Record<string, any>) : {}; } catch { parsed = { __raw: text }; }
  return { status: res.status, body: parsed };
}
/** Telefonen går på kanal `mobile` (som iOS-appen); eieren i nettleseren på `web`. */
const asPhone = (proc: Proc, path: string, body: Record<string, unknown> = {}): Promise<Resp> => post(proc, path, body, PHONE, "mobile");
/* eslint-enable @typescript-eslint/no-explicit-any */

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

interface LogEvent { msg: string; job?: string; reason?: string; [key: string]: unknown }
/** Alle JSON-logglinjer med `msg` lik gitt verdi (prosessene logger én JSON-linje per hendelse). */
function events(proc: Proc, msg: string): LogEvent[] {
  const out: LogEvent[] = [];
  for (const line of proc.log.split("\n")) {
    if (!line.includes(`"msg":"${msg}"`)) continue;
    try { out.push(JSON.parse(line.slice(line.indexOf("{"))) as LogEvent); } catch { /* en avkortet linje i ringbufferen */ }
  }
  return out;
}
const skippedJobs = (proc: Proc): string[] => events(proc, "sweep_skipped_kill_switch").map((e) => String(e.job));

const scalar = async (sql: string, params: unknown[] = []): Promise<number> => Number((await admin.query(sql, params)).rows[0]?.n ?? 0);
const captureRows = (): Promise<number> => scalar("SELECT count(*) AS n FROM vision_capture_requests WHERE tenant_id = $1", [TENANT]);
const brakeRows = (): Promise<number> => scalar("SELECT count(*) AS n FROM owner_control_state WHERE control_kind = 'kill_switch'");

async function brakeOn(proc: Proc): Promise<void> {
  const res = await post(proc, "/executive/mutate", { action: "activate_kill_switch", parameters: { reason: "secfix4 flyttest" } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(await brakeRows(), "bremsen står som en varig rad i owner_control_state (samme kilde som Policy Gateway)").toBe(1);
}
async function brakeOff(proc: Proc): Promise<void> {
  const res = await post(proc, "/executive/mutate", { action: "deactivate_kill_switch", parameters: {} });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(await brakeRows()).toBe(0);
}

let procA: Proc;
let cameraId = "";
let firstRequestId = "";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sfx4-flow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [TENANT]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, TENANT]);
  for (const space of ["personal", "business", "home"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-sfx4-${space}`, TENANT, space]);
  }
  for (const d of DEVICES) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [d.device_id, d.tenant_id, d.person_id, keys[d.device_id]?.publicKeyPem]);
  }
  // To ekte betalinger som venter på leverandørens utfall: det er dem de daglige synkene skal forsøke å hente (og som bremsen skal la stå urørt).
  for (const provider of ["stripe", "vipps"]) {
    await admin.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, memory_space_id, idempotency_key, state, purpose, amount_ore, currency, vendor_name, account_code, provider, provider_ref)
       VALUES ($1, $2, 'business', $3, 'provider_acknowledged', 'Flyttest', 5000, 'NOK', 'Leverandor', '6300', $4, $1)`,
      [`pi-sfx4-${provider}`, TENANT, `idem-sfx4-${provider}-0001`, provider]
    );
  }
  procA = await startApi("api-brake-off", BASE_FLAGS);
}, 420_000);

afterAll(async () => {
  for (const p of procs) await p.stop("SIGKILL");
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("F1: bremsen AV - grunnlinjen (prosess A)", () => {
  it("api kommer opp, og bremsen er av: ingen rad i owner_control_state, ingen hopp-logg", async () => {
    expect(procA.log).not.toContain("startup_failed");
    expect(procA.exited).toBe(false);
    expect((await fetch(`${procA.url}/health`)).status).toBe(200);
    expect(await brakeRows()).toBe(0);
    expect(skippedJobs(procA)).toEqual([]);
  });

  it("POSITIV KONTROLL: med bremsen AV forsøker stripe- og vipps-synkene å hente leverandørens utfall (uten nøkler feiler forsøket - men forsøket ER det bremsen skal hindre), og ingen jobb hoppes over", async () => {
    await until("stripe- og vipps-synkens første forsøk", async () => (events(procA, "stripe_payment_sync_failed").length > 0 && events(procA, "vipps_payment_sync_failed").length > 0 ? true : undefined), 170_000, 2_000);
    expect(events(procA, "stripe_payment_sync_failed")[0]).toMatchObject({ tenant_id: TENANT, payment_intent_id: "pi-sfx4-stripe" });
    expect(events(procA, "vipps_payment_sync_failed")[0]).toMatchObject({ tenant_id: TENANT, payment_intent_id: "pi-sfx4-vipps" });
    expect(skippedJobs(procA), "med bremsen AV er innpakningen gjennomsiktig: ingen hopp-logg").toEqual([]);
  }, 200_000);

  it("vision med bremsen AV: kamera registreres (ingen kill_switch-nøkkel), opptaksforespørsel 200, og telefonen får oppdraget sitt", async () => {
    const registered = await post(procA, "/vision/cameras/register", { label: "Flyttest-kamera", source_type: "iphone", source_ref: PHONE.device_id, zone_kind: "home", route_policy: "local_only" });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    expect(Object.keys(registered.body).sort()).toEqual(["data", "ok"]);
    cameraId = registered.body["data"]["camera_id"] as string;
    const before = await captureRows();
    const requested = await post(procA, "/vision/capture/request", { camera_id: cameraId, idempotency_key: "sfx4-flow-req-0001", ttl_seconds: 900 });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(Object.keys(requested.body).sort()).toEqual(["data", "ok"]);
    firstRequestId = requested.body["data"]["request_id"] as string;
    expect(await captureRows()).toBe(before + 1);
    const pending = await asPhone(procA, "/vision/capture/pending");
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    expect(pending.body["data"]["requests"].map((r: { request_id: string }) => r.request_id)).toEqual([firstRequestId]);
    expect(Object.keys(pending.body)).not.toContain("kill_switch");
  });
});

describe("F2: eieren slår bremsen PÅ gjennom den EKTE eierruten - effekt-rutene avvises før noe skrives eller køes", () => {
  it("den KJØRENDE executive-drain-intervallen (hvert 2. sekund) ser bremsen uten omstart: hopp-logg for `executive-drain` kommer mens bremsen er på, og ikke før", async () => {
    expect(skippedJobs(procA).filter((j) => j === "executive-drain"), "ingen hopp før bremsen slås på").toEqual([]);
    await brakeOn(procA);
    try {
      await until("hopp-logg for executive-drain", async () => (skippedJobs(procA).includes("executive-drain") ? true : undefined), 20_000, 500);
    } finally {
      await brakeOff(procA);
    }
    const first = events(procA, "sweep_skipped_kill_switch").find((e) => e.job === "executive-drain");
    expect(first).toMatchObject({ msg: "sweep_skipped_kill_switch", job: "executive-drain", reason: "kill_switch_active" });
  }, 60_000);

  it("capture/request: 503 effect_blocked/kill_switch_active, INGEN ny rad i køen, DENY-revisjon; enhetens hentepunkt er frosset og leverer ingenting; opplasting avvises", async () => {
    const rowsBefore = await captureRows();
    const auditBefore = await scalar("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type = 'vision.capture_requested'", [TENANT]);
    await brakeOn(procA);
    try {
      const braked = await post(procA, "/vision/capture/request", { camera_id: cameraId, idempotency_key: "sfx4-flow-req-0002", ttl_seconds: 900 });
      expect(braked.status, JSON.stringify(braked.body)).toBe(503);
      expect(braked.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
      expect(typeof braked.body["request_id"]).toBe("string");
      expect(braked.body["data"]).toBeUndefined();
      expect(await captureRows(), "ingen rad i opptakskøen").toBe(rowsBefore);
      expect(await scalar("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type = 'vision.capture_requested'", [TENANT])).toBe(auditBefore);
      const denied = await admin.query("SELECT decision, reason, action FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND action = 'POST /vision/capture/request' ORDER BY audit_id DESC LIMIT 1", [TENANT]);
      expect(denied.rows[0]).toMatchObject({ decision: "DENY", reason: "kill_switch_active", action: "POST /vision/capture/request" });
      // enhetens oppsamlingspunkt: det allerede køede oppdraget leveres IKKE mens bremsen er på
      const pending = await asPhone(procA, "/vision/capture/pending");
      expect(pending.status, JSON.stringify(pending.body)).toBe(503);
      expect(pending.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
      expect(pending.body["data"]).toBeUndefined();
      const upload = await asPhone(procA, "/vision/capture/upload", { request_id: firstRequestId, media_type: "image/jpeg", byte_length: 3, sha256: "0".repeat(64), issued_at: new Date().toISOString(), signature: "x".repeat(20), data_base64: "AAAA" });
      expect(upload.status, JSON.stringify(upload.body)).toBe(503);
      expect(upload.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
      expect(((await admin.query("SELECT state FROM vision_capture_requests WHERE request_id = $1", [firstRequestId])).rows[0] as { state: string }).state).toBe("pending");
    } finally {
      await brakeOff(procA);
    }
  }, 60_000);

  it("konfig-rute virker men bærer kill_switch: active; stopp-rute (fjern kamera) og lese-rute virker uten markør; autentisering (`/session/authorize`) virker midt i bremsen; bremsen kan slås AV (selvgjenoppretting)", async () => {
    const spare = await post(procA, "/vision/cameras/register", { label: "Reserve", source_type: "iphone", source_ref: "dev-sfx4-spare", zone_kind: "home", route_policy: "local_only" });
    expect(spare.status, JSON.stringify(spare.body)).toBe(200);
    const spareId = spare.body["data"]["camera_id"] as string;
    await brakeOn(procA);
    try {
      const updated = await post(procA, "/vision/cameras/update", { camera_id: cameraId, cooldown_seconds: 90 });
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      expect(updated.body).toMatchObject({ ok: true, kill_switch: "active" });
      const listed = await post(procA, "/vision/cameras/list", {});
      expect(listed.status).toBe(200);
      expect(Object.keys(listed.body)).not.toContain("kill_switch");
      const removed = await post(procA, "/vision/cameras/remove", { camera_id: spareId, confirm: true, confirm_camera_id: spareId });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      expect(Object.keys(removed.body)).not.toContain("kill_switch");
      const fresh = await mintGrant(procA.url, { ...WEB, channel: "web" }, keys[WEB.device_id] as TestDeviceKey);
      expect(fresh.length, "en ny økt kan utstedes mens bremsen er på (ingen utestenging)").toBeGreaterThan(20);
    } finally {
      await brakeOff(procA);
    }
    const after = await post(procA, "/vision/cameras/update", { camera_id: cameraId, cooldown_seconds: 91 });
    expect(after.status).toBe(200);
    expect(Object.keys(after.body), "markøren er borte når bremsen er av").not.toContain("kill_switch");
  }, 60_000);

});

describe("F3: bremsen AV igjen - køen er frosset, ikke tapt (ingen omstart)", () => {
  it("samme oppdrag leveres til telefonen, en ny forespørsel virker, og ingen av de avviste forespørslene ble noen gang kjørt", async () => {
    expect(await brakeRows()).toBe(0);
    const pending = await asPhone(procA, "/vision/capture/pending");
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    expect(pending.body["data"]["requests"].map((r: { request_id: string }) => r.request_id), "kun det opprinnelige oppdraget - det avviste (0002) finnes ikke").toEqual([firstRequestId]);
    expect(Object.keys(pending.body)).not.toContain("kill_switch");
    const again = await post(procA, "/vision/capture/request", { camera_id: cameraId, idempotency_key: "sfx4-flow-req-0003", ttl_seconds: 900 });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await scalar("SELECT count(*) AS n FROM vision_capture_requests WHERE tenant_id = $1 AND state = 'pending'", [TENANT])).toBe(2);
  });
});

describe("F4: planlagte løp - prosess B startes med bremsen ALLEREDE på", () => {
  let procB: Proc;

  it("de sju daglige effektjobbene (og executive-drain) hopper over med logg, ingen leverandørforsøk, betalingene er urørt, og dagen er bokført som fullført uten feil", async () => {
    await procA.stop("SIGKILL");
    await admin.query("DELETE FROM scheduler_state"); // et rent utgangspunkt: prosess A sine claims hører til en annen kjøring
    await admin.query(
      "INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4 flyttest', $1, now()) ON CONFLICT (control_kind, control_target) DO UPDATE SET changed_at = now()",
      [OWNER]
    );
    procB = await startApi("api-brake-on", BASE_FLAGS);
    const attemptMsgs = ["stripe_payment_sync_failed", "vipps_payment_sync_failed", "stripe_sweep_tenant_failed", "vipps_sweep_tenant_failed"];
    const attempted = (): number => attemptMsgs.reduce((n, msg) => n + events(procB, msg).length, 0);
    const allSkipped = (): boolean => [...DAILY_EFFECT_JOBS, "executive-drain"].every((job) => skippedJobs(procB).includes(job));
    // Første tikk er ~60 s etter oppstart. Rød-sti (kode UTEN bremsen): synkene forsøker og logger feil -> vi stopper ventingen så snart ett forsøk er sett, og forventningene under feiler med en tydelig melding.
    await until("alle effektjobber har hoppet over (eller et leverandørforsøk er sett)", async () => (allSkipped() || attempted() > 0 ? true : undefined), 200_000, 2_000);
    expect(attempted(), `leverandørforsøk mens bremsen er på:\n${attemptMsgs.flatMap((m) => events(procB, m)).map((e) => JSON.stringify(e)).join("\n")}`).toBe(0);
    for (const job of [...DAILY_EFFECT_JOBS, "executive-drain"]) {
      expect(events(procB, "sweep_skipped_kill_switch").find((e) => e.job === job), `hopp-logg for ${job}`).toMatchObject({ msg: "sweep_skipped_kill_switch", job, reason: "kill_switch_active" });
    }
    // dagen er bokført som fullført (samme konvensjon som `sweep_skipped_owner_pause`: en bevisst pause er ikke en feil og gir aldri nytt forsøk) - uten last_error
    const rows = await until("scheduler_state er oppdatert for alle sju jobbene", async () => {
      const r = (await admin.query("SELECT job_name, attempts, completed_at, last_error FROM scheduler_state WHERE job_name = ANY($1::text[])", [[...DAILY_EFFECT_JOBS]])).rows as Array<{ job_name: string; attempts: number; completed_at: Date | null; last_error: string | null }>;
      return r.length === DAILY_EFFECT_JOBS.length && r.every((x) => x.completed_at !== null) ? r : undefined;
    }, 30_000, 1_000);
    for (const row of rows) expect(row, row.job_name).toMatchObject({ attempts: 1, last_error: null });
    // leverandørbetalingene er urørt (ingen tilstandsendring, ingen anomali-flagg)
    const intents = (await admin.query("SELECT payment_intent_id, state, anomaly_flags FROM payment_intents WHERE tenant_id = $1 ORDER BY payment_intent_id", [TENANT])).rows;
    expect(intents).toEqual([
      { payment_intent_id: "pi-sfx4-stripe", state: "provider_acknowledged", anomaly_flags: [] },
      { payment_intent_id: "pi-sfx4-vipps", state: "provider_acknowledged", anomaly_flags: [] }
    ]);
    for (const job of DAILY_EFFECT_JOBS) expect(procB.log, `${job}: ingen tikk-feil`).not.toContain(`"msg":"daily_scheduler_tick_failed","job_name":"${job}"`);
  }, 360_000);

  it("prosess B er ellers frisk: /health er 200, og eierens egen vei ut av bremsen virker (deaktivering) - bremsen er en pause, ikke en utestenging", async () => {
    expect((await fetch(`${procB.url}/health`)).status).toBe(200);
    const off = await post(procB, "/executive/mutate", { action: "deactivate_kill_switch", parameters: {} });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(await brakeRows()).toBe(0);
    const requested = await post(procB, "/vision/cameras/list", {});
    expect(requested.status).toBe(200);
  }, 60_000);
});

describe("F5: flyttesten er koblet til registeret", () => {
  it("hver jobb flyttesten forventer å se hoppe over er `effect` + `underBrake` i registeret (ingen drift mellom test og register)", async () => {
    const register = JSON.parse(await readFile(REGISTER_PATH, "utf8")) as { jobs: Array<{ job: string; class: string; gate?: string }> };
    for (const job of [...DAILY_EFFECT_JOBS, "executive-drain"]) {
      expect(register.jobs.find((j) => j.job === job), job).toMatchObject({ class: "effect", gate: "underBrake" });
    }
  });
});
