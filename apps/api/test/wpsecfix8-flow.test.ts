import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deviceKeyDigestFromPem, signDeviceProof, type DeviceProofPurpose } from "@jarvis/contracts";
import { createEnrollmentTicket, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-SECFIX8, flyttest gjennom EKTE `main.ts` og `worker-main.ts` (egne prosesser, ekte Postgres, ekte HTTP).
 *
 *  H1: en ukjent `JARVIS_CLASS_C_PIPELINE` avslutter både api og worker (kode 1, feilkoden i loggen); `observe` kommer i gang. Fanger en av røttene feilen og faller tilbake til AV, blir testen rød.
 *  Workeren stopper også på en ukjent `JARVIS_TOOL_LEDGER_RECONCILE` (den har ingen egen leser der; api avviser den allerede).
 *  H5 (F6 INFO-6): demo-enheten `dev-web` (seedet når `JARVIS_ENV` ikke er produksjon) kan hverken BRUKES eller INNRULLERES uten eierbillett: den har ingen nøkkel, så ingen økt, ingen taleøkt, ingen rolle som vitne, ingen
 *      re-nøkling med en annen enhets bevis, ingen innrulling uten eller med feil billett; positiv kontroll: eierens billett for nettopp `dev-web` virker. I produksjon seedes den ikke.
 *  H3: oppstartslinjen og eierens `/infra/status.guard_switches` viser de samme navnene og modusene (en bryter som er av vises `off`); en annen grant-innehaver ser ikke feltet.
 *  H4: workeren logger at finanslåsens flagg er PÅ (ledningen til `ToolGateway` er låst av `wpsecfix8-root-parity.test.ts`).
 * Alt er sammensatt ved kjøring; ingen verdier som ligner hemmeligheter.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_sf8_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const DB = "jarvis_sf8_dev";
const TENANT = "tenant-sf8";
const OWNER = "person-sf8-owner";
const MEMBER = "person-sf8-member";

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let pgPort = 0;
let baseUrl = "";
let apiLog = "";
let workerLog = "";
/** Miljøet begge prosessene starter med (mot testdatabasen). */
let common: NodeJS.ProcessEnv = {};
const children: ChildProcess[] = [];
const web = { id: "web-sf8", person: OWNER, keys: newKeys() };
const memberDevice = { id: "web-sf8-m", person: MEMBER, keys: newKeys() };
let devWebRowsInProduction = -1;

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

/** Starter en inngang og venter til den skriver ferdigfrasen, avslutter (all utdata lest) eller fristen går ut; hele loggen samles til den avsluttes. */
async function launch(entry: string, env: NodeJS.ProcessEnv, readyPhrase: string): Promise<{ child: ChildProcess; log: () => string }> {
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-sf8-"));
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", entry)], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  let closed = false;
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("close", () => {
    closed = true;
  });
  const t0 = Date.now();
  while (!log.includes(readyPhrase) && !closed && Date.now() - t0 < 150_000) await new Promise((r) => setTimeout(r, 200));
  return { child, log: () => log };
}

/** `launch`, men krever at prosessen kom i gang. */
async function start(entry: string, env: NodeJS.ProcessEnv, readyPhrase: string): Promise<{ child: ChildProcess; log: () => string }> {
  const run = await launch(entry, env, readyPhrase);
  if (!run.log().includes(readyPhrase)) throw new Error(`${entry} startet ikke (exit ${String(run.child.exitCode)}):\n${run.log().slice(-2500)}`);
  return run;
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function challengeFor(deviceId: string, purpose: DeviceProofPurpose): Promise<string> {
  const issued = await post("/devices/challenge", { device_id: deviceId, purpose });
  expect(issued.status).toBe(200);
  return issued.body["challenge"] as string;
}

async function authorizeSession(deviceId: string, person: string, signer: KeyObject, space = "personal") {
  const challenge = await challengeFor(deviceId, "session");
  const signature = signDeviceProof(signer, { purpose: "session", challenge });
  return post("/session/authorize", { channel: "web", person_id: person, tenant_id: TENANT, device_id: deviceId, memory_space: space, device_proof: { challenge, signature } });
}

async function grantFor(device: { id: string; person: string; keys: KeyPair }, space: string): Promise<string> {
  const ok = await authorizeSession(device.id, device.person, device.keys.privateKey, space);
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return (ok.body["grant"] as { grant_token: string }).grant_token;
}

/** `enroll`-bevis: utfordring for formålet `enroll`, signatur over den domeneskilte meldingen bundet til nøkkelen som skal innrulleres. */
async function registerByProof(authorizing: string, signer: KeyObject, target: string, pem: string) {
  const challenge = await challengeFor(authorizing, "enroll");
  const signature = signDeviceProof(signer, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(pem) });
  return post("/devices/register", { tenant_id: TENANT, person_id: OWNER, device: { device_id: target, public_key_pem: pem }, enrollment: { kind: "device_proof", authorizing_device_id: authorizing, challenge, signature } });
}

const registerByTicket = (target: string, pem: string, ticket: string) =>
  post("/devices/register", { tenant_id: TENANT, person_id: OWNER, device: { device_id: target, public_key_pem: pem }, enrollment: { kind: "enrollment_ticket", ticket } });

const storedKey = async (deviceId: string): Promise<string | null | undefined> => (await admin.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [deviceId])).rows[0]?.public_key_pem;

function modeLine(log: string, role: string): Record<string, string> | undefined {
  for (const line of log.split("\n")) {
    if (!line.includes('"guard_switch_modes"')) continue;
    const parsed = JSON.parse(line) as { process: string; modes: Record<string, string> };
    if (parsed.process === role) return parsed.modes;
  }
  return undefined;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf8-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  await leased.postgres.createDatabase(DB);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: DB, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Flow','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Flow'), ('${MEMBER}','Flow medlem') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${OWNER}','${TENANT}','owner'), ('${MEMBER}','${TENANT}','member') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf8','${TENANT}','personal'), ('sp-sf8-b','${TENANT}','business') ON CONFLICT DO NOTHING;
  `);
  // Seed-radene skrives i drift av migreringssteget (`migrate-main.ts`), ikke av `main.ts`: først produksjon (ingen demo-rad), så dev (demo-raden kommer til).
  const owner = { tenant_id: TENANT, owner_person_id: OWNER, owner_display_name: "Flow" };
  const saved = process.env["JARVIS_ENV"];
  try {
    process.env["JARVIS_ENV"] = "production";
    await seedOwner(admin, owner);
    devWebRowsInProduction = (await admin.query("SELECT 1 FROM devices WHERE device_id = 'dev-web'")).rowCount ?? -1;
    process.env["JARVIS_ENV"] = "dev";
    await seedOwner(admin, owner);
  } finally {
    if (saved === undefined) delete process.env["JARVIS_ENV"];
    else process.env["JARVIS_ENV"] = saved;
  }
  for (const d of [web, memberDevice]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
      [d.id, TENANT, d.person, pemOf(d.keys.publicKey)]
    );
  }
  const port = await freePort();
  common = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(pgPort), JARVIS_DB_NAME: DB, JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PW, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow",
    // H3: noen brytere settes eksplisitt, så oversikten har noe annet enn standard å vise.
    JARVIS_MEMORY_AUTO_APPROVE: "false", JARVIS_TOOL_CALL_ABORT: "off", JARVIS_RESTRICTED_CONTEXT_GUARD: "on"
  };
  const api = await start("main.ts", { ...common, JARVIS_API_PORT: port }, "jarvis-api listening");
  apiLog = api.log();
  baseUrl = `http://127.0.0.1:${port}`;
  const worker = await start("worker-main.ts", common, "jarvis-worker started");
  workerLog = worker.log();
  await killAndWait(worker.child);
}, 400_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  await admin?.end();
  await stopPg?.();
}, 120_000);

describe("H5: demo-enheten dev-web kan ikke brukes eller innrulleres uten eierbillett", () => {
  it("seedes ikke i produksjon; i dev er den en rad UTEN nøkkel (ingenting å bevise noe med)", async () => {
    expect(devWebRowsInProduction).toBe(0);
    const rows = await admin.query("SELECT public_key_pem, device_kind, revoked_at FROM devices WHERE device_id = 'dev-web'");
    expect(rows.rows).toEqual([{ public_key_pem: null, device_kind: "web_browser", revoked_at: null }]);
  });

  it("ingen økt og ingen taleøkt: et bevis med en vilkårlig nøkkel avslås, og ingen grant utstedes", async () => {
    const attacker = newKeys();
    const session = await authorizeSession("dev-web", OWNER, attacker.privateKey);
    expect(session.status).toBe(403);
    expect(session.body["reason"]).toBe("device_proof_invalid");
    expect(session.body).not.toHaveProperty("grant");
    const challenge = await challengeFor("dev-web", "voice_session");
    const voice = await post("/voice/session/authorize", { person_id: OWNER, tenant_id: TENANT, device_id: "dev-web", memory_space: "personal", device_proof: { challenge, signature: signDeviceProof(attacker.privateKey, { purpose: "voice_session", challenge }) } });
    expect(voice.status).toBe(403);
    expect(voice.body).not.toHaveProperty("grant");
    expect((await admin.query("SELECT 1 FROM session_grants WHERE tenant_id = $1", [TENANT])).rowCount).toBe(0);
  });

  it("ingen rolle som vitne, ingen innrulling uten billett, ingen re-nøkling med en annen enhets bevis; nøkkelen står fortsatt tom", async () => {
    const attacker = newKeys();
    const pem = pemOf(attacker.publicKey);
    const vouch = await registerByProof("dev-web", attacker.privateKey, "ny-sf8", pem);
    expect(vouch.status).toBe(403);
    expect(vouch.body["reason"]).toBe("authorizing_device_proof_invalid");
    expect(await storedKey("ny-sf8")).toBeUndefined();
    const self = await registerByProof("dev-web", attacker.privateKey, "dev-web", pem);
    expect(self.status).toBe(403);
    const other = await registerByProof(web.id, web.keys.privateKey, "dev-web", pem);
    expect(other.status).toBe(403);
    expect(other.body["reason"]).toBe("enrollment_ticket_required");
    const bare = await post("/devices/register", { tenant_id: TENANT, person_id: OWNER, device: { device_id: "dev-web", public_key_pem: pem } });
    expect(bare.status).toBe(400);
    const forged = await registerByTicket("dev-web", pem, `${randomBytes(24).toString("base64url")}`);
    expect(forged.status).toBe(403);
    const elsewhere = await createEnrollmentTicket(admin, { tenant_id: TENANT, person_id: OWNER, device_id: "annen-sf8", device_kind: "web_browser" });
    const wrongDevice = await registerByTicket("dev-web", pem, elsewhere.ticket);
    expect(wrongDevice.status).toBe(403);
    expect(await storedKey("dev-web")).toBeNull();
  });

  it("positiv kontroll: eierens billett for dev-web innruller den, og den nye nøkkelen gir en økt", async () => {
    const ticket = await createEnrollmentTicket(admin, { tenant_id: TENANT, person_id: OWNER, device_id: "dev-web", device_kind: "web_browser" });
    const keys = newKeys();
    const ok = await registerByTicket("dev-web", pemOf(keys.publicKey), ticket.ticket);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await authorizeSession("dev-web", OWNER, keys.privateKey)).status).toBe(200);
  });
});

describe("H3: eierens oversikt over vernebrytere", () => {
  it("oppstartslinjen finnes én gang i api-prosessen og viser av/på som satt (kun navn og modus)", () => {
    const modes = modeLine(apiLog, "api");
    expect(modes, apiLog.slice(0, 2000)).toMatchObject({
      JARVIS_MEMORY_AUTO_APPROVE: "off", JARVIS_TOOL_CALL_ABORT: "off", JARVIS_RESTRICTED_CONTEXT_GUARD: "on", JARVIS_PLATFORM_VAULT: "off", JARVIS_CLASS_C_PIPELINE: "off", JARVIS_MC_SECEVENTS: "off", JARVIS_ENV: "not_production"
    });
    expect(apiLog.split("\n").filter((l) => l.includes('"guard_switch_modes"'))).toHaveLength(1);
    expect(Object.values(modes!).every((v) => /^[a-z_]+$/.test(v))).toBe(true);
  });

  it("/infra/status gir eieren `guard_switches` identisk med oppstartslinjen (en bryter som er av vises `off`)", async () => {
    const owner = await post("/infra/status", { grant_token: await grantFor(web, "personal") });
    expect(owner.status).toBe(200);
    expect(owner.body["guard_switches"]).toEqual(modeLine(apiLog, "api"));
    expect((owner.body["guard_switches"] as Record<string, string>)["JARVIS_MEMORY_AUTO_APPROVE"]).toBe("off");
  });

  it("en annen grant-innehaver i samme tenant ser ikke feltet", async () => {
    const member = await post("/infra/status", { grant_token: await grantFor(memberDevice, "business") });
    expect(member.status).toBe(200);
    expect(member.body).not.toHaveProperty("guard_switches");
  });
});

describe("H1: en ukjent klasse C-modus stopper api og worker (ekte prosesser mot databasen)", () => {
  const ROOTS = [
    { name: "api", entry: "main.ts", ready: "jarvis-api listening", extra: async (): Promise<NodeJS.ProcessEnv> => ({ JARVIS_API_PORT: await freePort() }) },
    { name: "worker", entry: "worker-main.ts", ready: "jarvis-worker started", extra: async (): Promise<NodeJS.ProcessEnv> => ({}) }
  ];

  for (const root of ROOTS) {
    it(`${root.name}: ukjent verdi avslutter med kode 1 og navngir feilen; prosessen kommer aldri i gang`, async () => {
      const run = await launch(root.entry, { ...common, ...(await root.extra()), JARVIS_CLASS_C_PIPELINE: "enforced" }, root.ready);
      expect(run.log()).not.toContain(root.ready);
      expect(run.child.exitCode, run.log().slice(-2500)).toBe(1);
      expect(run.log()).toContain("jarvis_class_c_pipeline_invalid");
    }, 200_000);

    it(`${root.name}: positiv kontroll - observe kommer i gang`, async () => {
      const run = await start(root.entry, { ...common, ...(await root.extra()), JARVIS_CLASS_C_PIPELINE: "observe" }, root.ready);
      expect(run.log()).not.toContain("jarvis_class_c_pipeline_invalid");
      await killAndWait(run.child);
    }, 200_000);
  }
});

describe("workeren stopper også på en ukjent verdi ingen egen leser der kontrollerer (tool-ledger-avstemmingen)", () => {
  it("ukjent verdi avslutter med kode 1 og navnet i feilen (ikke verdien); workeren kommer aldri i gang", async () => {
    const run = await launch("worker-main.ts", { ...common, JARVIS_TOOL_LEDGER_RECONCILE: "Sf8-Av" }, "jarvis-worker started");
    expect(run.log()).not.toContain("jarvis-worker started");
    expect(run.child.exitCode, run.log().slice(-2500)).toBe(1);
    expect(run.log()).toContain("guard_mode_invalid: JARVIS_TOOL_LEDGER_RECONCILE");
    expect(run.log()).not.toContain("Sf8-Av");
  }, 200_000);

  it("positiv kontroll: en gyldig verdi (store bokstaver tillatt) kommer i gang", async () => {
    const run = await start("worker-main.ts", { ...common, JARVIS_TOOL_LEDGER_RECONCILE: " On " }, "jarvis-worker started");
    expect(modeLine(run.log(), "worker")).toMatchObject({ JARVIS_TOOL_LEDGER_RECONCILE: "on" });
    await killAndWait(run.child);
  }, 200_000);
});

describe("H4: workeren har flagget og lås-konfigurasjonen", () => {
  it("workeren logger finanslåsen PÅ og sine vernebrytere (samme navn som api, uten api-only rader)", () => {
    expect(workerLog).toContain('{"msg":"restricted_context_guard","enabled":true}');
    const modes = modeLine(workerLog, "worker");
    expect(modes).toMatchObject({ JARVIS_RESTRICTED_CONTEXT_GUARD: "on", JARVIS_MEMORY_AUTO_APPROVE: "off" });
    expect(modes).not.toHaveProperty("JARVIS_STEPUP_CHANNEL_BINDING");
    expect(modes).not.toHaveProperty("JARVIS_MC_SECEVENTS");
  });
});
