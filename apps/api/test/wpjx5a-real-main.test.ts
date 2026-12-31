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
import { isSundayOrNorwegianHoliday } from "@jarvis/comms";
import { signDeviceProof } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { signFakeWebhook } from "@jarvis/telephony";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-JX5a flyttest (BUILD-RULES §7), KOBLINGEN: `apps/api/src/main.ts` kjøres som en EKTE prosess (ekte Postgres som app-rolle uten RLS-omgåelse, ekte HTTP, ekte enhetsbevis) med flagget PÅ og falsk leverandør:
 * innkommende signert hendelse og eierens utgående handlinger går gjennom den faktiske sammensetningen (ruter, step-up, ToolGateway, klasse D, policy, nødbrems, revisjon). Flagget AV (og PÅ uten `enforce`) gir
 * verken ruter eller spor. Den lykkede oppringingen bevises i `wpjx5a-flow.test.ts` (klasse D krever en varslingskanal, og uten den skal ingen ringes: det bevises her).
 * Hermetisk: kun loopback og selv-valgte JARVIS_*-variabler; ingen verdi ligner en ekte hemmelighet (alt sammensettes ved kjøring).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_jx5arm_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const WEBHOOK_SECRET = randomBytes(24).toString("hex");
const T_MAIN = "tenant-jx5arm-main";
const T_OTHER = "tenant-jx5arm-other";
const P_OWNER = "person-jx5arm-owner";
const P_MEMBER = "person-jx5arm-member";
const P_OTHER = "person-jx5arm-other";
const num = (n: number): string => `+47${String(40_500_000 + n)}`;
const NUMBER = num(1);
const TRANSFER = num(2);
const RECIPIENT = num(100);

let stopPg: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let pgPort = 0;
const dbName = "jarvis_jx5arm_main";

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
interface Reply { status: number; body: Record<string, unknown> }
interface Principal { person: string; tenant: string; device: string; keys: KeyPair; token: string }
const principal = (person: string, tenant: string, device: string, keys: KeyPair = newKeys()): Principal => ({ person, tenant, device, keys, token: "" });
const owner = principal(P_OWNER, T_MAIN, "dev-jx5arm-owner");
const ownerVoice = principal(P_OWNER, T_MAIN, "dev-jx5arm-owner", owner.keys);
const member = principal(P_MEMBER, T_MAIN, "dev-jx5arm-member");
const other = principal(P_OTHER, T_OTHER, "dev-jx5arm-other");

interface Api { base: string; log: () => string; stop(): Promise<void> }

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

/** Ringevinduet legges rundt NÅ (norsk time), så testen ikke avhenger av klokkeslettet; søndag/helligdag er ren kode og assertes separat. */
function callWindow(): Record<string, string> {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  return { JARVIS_COMMS_CALL_WINDOW_START: String(hour), JARVIS_COMMS_CALL_WINDOW_END: String((hour + 3) % 24) };
}

async function startApi(extra: Record<string, string>): Promise<Api> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: dbName,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: T_MAIN,
    JARVIS_OWNER_PERSON_ID: P_OWNER,
    JARVIS_OWNER_NAME: "Owner",
    JARVIS_VOICE_GATEWAY_HOSTS: "voice.jx5arm.example:3020",
    JARVIS_API_PORT: port,
    ...extra
  };
  let logText = "";
  const child: ChildProcess = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-jx5arm-")), stdio: ["ignore", "pipe", "pipe"] });
  const onData = (buf: Buffer): void => {
    logText += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  const started = Date.now();
  while (!logText.includes("jarvis-api listening") && exited === undefined && Date.now() - started < 200_000) await new Promise((r) => setTimeout(r, 250));
  if (!logText.includes("jarvis-api listening")) {
    child.kill("SIGKILL");
    throw new Error(`api startet ikke (exit ${String(exited)}):\n${logText.slice(-2500)}`);
  }
  return {
    base: `http://127.0.0.1:${port}`,
    log: () => logText,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((done) => {
        child.once("exit", () => done());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      });
    }
  };
}

let api: Api;

async function post(path: string, body: unknown, base = api.base): Promise<Reply> {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    parsed = { unparsed: true };
  }
  return { status: res.status, body: parsed };
}

async function authorizeWeb(p: Principal): Promise<void> {
  const issued = await post("/devices/challenge", { device_id: p.device, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(p.keys.privateKey, { purpose: "session", challenge });
  const r = await post("/session/authorize", { channel: "web", person_id: p.person, tenant_id: p.tenant, device_id: p.device, memory_space: "personal", device_proof: { challenge, signature } });
  p.token = (r.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
}

async function authorizeVoice(p: Principal): Promise<void> {
  const issued = await post("/devices/challenge", { device_id: p.device, purpose: "voice_session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(p.keys.privateKey, { purpose: "voice_session", challenge });
  const r = await post("/voice/session/authorize", { person_id: p.person, tenant_id: p.tenant, device_id: p.device, memory_space: "personal", device_proof: { challenge, signature } });
  p.token = (r.body["grant"] as { grant_token?: string } | undefined)?.grant_token ?? "";
}

const act = (who: Principal, action: string, parameters: Record<string, unknown>, idem?: string): Promise<Reply> =>
  post("/telephony/action", { grant_token: who.token, action, parameters, ...(idem !== undefined ? { idempotency_key: idem } : {}) });
const comms = (who: Principal, action: string, parameters: Record<string, unknown>, idem: string): Promise<Reply> => post("/comms/action", { grant_token: who.token, action, parameters, idempotency_key: idem });

async function webhook(event: Record<string, unknown>, options: { base?: string; secret?: string } = {}): Promise<Reply> {
  const raw = Buffer.from(JSON.stringify(event));
  const res = await fetch(`${options.base ?? api.base}/webhooks/telephony/events`, { method: "POST", headers: { "content-type": "application/json", ...signFakeWebhook(options.secret ?? WEBHOOK_SECRET, raw, new Date()) }, body: raw });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}
const instructions = (r: Reply): Array<Record<string, unknown>> => (r.body["instructions"] ?? []) as Array<Record<string, unknown>>;
const incoming = (callId: string, remote: string | null): Record<string, unknown> => ({ type: "incoming_call", event_id: `ev-${randomBytes(5).toString("hex")}`, provider_call_id: callId, service_number: NUMBER, remote_number: remote });
const row = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown> | undefined> => (await admin.query(sql, params)).rows[0] as Record<string, unknown> | undefined;
const count = async (table: string): Promise<number> => Number((await row(`SELECT count(*)::int AS n FROM ${table}`))?.["n"] ?? 0);

const onEnv = (): Record<string, string> => ({
  JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
  JARVIS_TELEPHONY: "on",
  JARVIS_TELEPHONY_PROVIDER: "fake",
  JARVIS_TELEPHONY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  JARVIS_COMMS_OUTBOUND: "on",
  JARVIS_COMMS_CHANNELS: "phone",
  JARVIS_COMMS_CALLS: "on",
  JARVIS_COMMS_CONTENT_PEPPER: randomBytes(32).toString("hex"),
  JARVIS_TWILIO_AUTH_TOKEN: `tw-${randomBytes(12).toString("hex")}`,
  ...callWindow()
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx5arm-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), { identity: { user: "postgres", password: PG_PW, database: "postgres" } });
  stopPg = leased.stop;
  pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();
  await leased.postgres.createDatabase(dbName);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: dbName, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person'), ('${T_OTHER}','Other','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner'), ('${P_MEMBER}','Member'), ('${P_OTHER}','Other') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner'), ('${P_MEMBER}','${T_MAIN}','member'), ('${P_OTHER}','${T_OTHER}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-jx5arm-a','${T_MAIN}','personal'), ('sp-jx5arm-b','${T_OTHER}','personal') ON CONFLICT DO NOTHING;
  `);
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  for (const p of [owner, member, other]) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
      [p.device, p.tenant, p.person, p.keys.publicKey.export({ type: "spki", format: "pem" }).toString()]);
  }
  api = await startApi(onEnv());
  await authorizeWeb(owner);
  await authorizeVoice(ownerVoice);
  await authorizeWeb(member);
  await authorizeWeb(other);
}, 420_000);

afterAll(async () => {
  await api?.stop();
  await admin?.end();
  await stopPg?.();
}, 120_000);

let numberId = "";

describe("flagg PÅ: ekte main.ts med falsk leverandør", () => {
  it("oppstarten melder telefoni med falsk leverandør uten å lekke noe", () => {
    expect(api.log()).toContain('"msg":"telephony_enabled"');
    expect(api.log()).toContain('"provider":"fake"');
    expect(api.log()).toContain('"outbound_calls":true');
    expect(api.log()).not.toContain(WEBHOOK_SECRET);
  });

  it("eierens handlinger: kun eier, step-up, og alt går gjennom gatewayen (revidert)", async () => {
    for (const [who, status, error] of [[member, 403, "owner_required"], [other, 403, "owner_required"], [ownerVoice, 403, "step_up_required"]] as const) {
      const r = await act(who, "configure_number", { e164: NUMBER });
      expect({ status: r.status, error: r.body["error"] }, JSON.stringify(r.body)).toEqual({ status, error });
    }
    expect(await count("telephony_numbers")).toBe(0);
    const configured = await act(owner, "configure_number", { e164: NUMBER, transfer_e164: TRANSFER, max_active_inbound: 3 });
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);
    numberId = String(((configured.body["data"] as Record<string, unknown>)["number"] as Record<string, unknown>)["number_id"]);
    expect(await row("SELECT tenant_id, memory_space_id, created_by_person_id FROM telephony_numbers")).toEqual({ tenant_id: T_MAIN, memory_space_id: "personal", created_by_person_id: P_OWNER });
    const account = await comms(owner, "authorize_account", { channel: "phone", account_ref: NUMBER, provider: "twilio" }, "jx5arm-authorize-01");
    expect(account.status, JSON.stringify(account.body)).toBe(200);
    const audit = (await admin.query("SELECT action, type FROM audit_events WHERE tool_id = 'telephony' AND tenant_id = $1", [T_MAIN])).rows as Array<{ action: string; type: string }>;
    expect(audit.some((a) => a.action === "configure_number" && a.type === "tool.executed")).toBe(true);
    expect((await act(owner, "list_numbers", {})).status).toBe(200);
  });

  it("utgående: innleggelse ringer ikke; klasse D uten varslingskanal ringer ingen (fail closed)", async () => {
    const enqueued = await act(owner, "enqueue_call", { number_id: numberId, recipient: RECIPIENT, purpose: "transactional", purpose_basis: "order_or_agreement_followup", text: "Hei, det gjelder avtalen vår." }, "jx5arm-enqueue-01");
    expect(enqueued.status, JSON.stringify(enqueued.body)).toBe(200);
    const callId = String(((enqueued.body["data"] as Record<string, unknown>)["call"] as Record<string, unknown>)["call_id"]);
    expect(await row("SELECT state, direction, tenant_id, memory_space_id, actor_person_id FROM telephony_call_sessions WHERE call_id = $1", [callId])).toEqual({ state: "queued", direction: "outbound", tenant_id: T_MAIN, memory_space_id: "personal", actor_person_id: P_OWNER });

    const check = await act(owner, "check_queued_call", { call_id: callId });
    expect(check.status, JSON.stringify(check.body)).toBe(200);
    const closed = isSundayOrNorwegianHoliday(new Date(), "Europe/Oslo");
    expect(check.body["data"]).toMatchObject({ allowed: !closed, ...(closed ? { denial_codes: ["call_closed_sunday_or_holiday"] } : { denial_codes: [] }) });

    const placed = await act(owner, "place_call", { call_id: callId }, "jx5arm-place-01");
    expect({ status: placed.status, reason: placed.body["reason"] }, JSON.stringify(placed.body)).toEqual({ status: 403, reason: "class_d_notifier_not_ready" });
    expect(await row("SELECT state, provider_call_id FROM telephony_call_sessions WHERE call_id = $1", [callId])).toEqual({ state: "queued", provider_call_id: null });
    expect(await count("comms_outbound_log")).toBe(0);
    expect((await act(owner, "cancel_call", { call_id: callId })).status).toBe(200);
  });

  it("innkommende: signatur er autentiseringen; nødord går til menneske/nødnummer; forfalskning avvises uten spor", async () => {
    const remote = num(200);
    const greeted = await webhook(incoming("pc-rm-1", remote));
    expect(greeted.status, JSON.stringify(greeted.body)).toBe(200);
    expect(instructions(greeted).some((i) => i["kind"] === "gather_speech")).toBe(true);
    const help = await webhook({ type: "speech", event_id: "ev-rm-help", provider_call_id: "pc-rm-1", service_number: NUMBER, utterance: "Det brenner her, hjelp meg" });
    expect(help.status).toBe(200);
    expect(instructions(help).find((i) => i["kind"] === "transfer")).toMatchObject({ to: TRANSFER });
    expect(await row("SELECT state, emergency, tenant_id, memory_space_id FROM telephony_call_sessions WHERE provider_call_id = 'pc-rm-1'")).toEqual({ state: "transfer_pending", emergency: true, tenant_id: T_MAIN, memory_space_id: "personal" });
    const forged = await webhook(incoming("pc-rm-forged", remote), { secret: "y".repeat(48) });
    expect(forged.status).toBe(401);
    expect(await row("SELECT 1 FROM telephony_call_sessions WHERE provider_call_id = 'pc-rm-forged'")).toBeUndefined();
    // Eieren leser samtalen uten hele nummeret.
    const listed = await act(owner, "list_calls", { direction: "inbound" });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(remote);
  });

  it("nødbremsen (varig rad) stopper automatikken og utsendelsen gjennom den ekte sammensetningen", async () => {
    await admin.query("INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'jx5a flyttest', $1, now())", [P_OWNER]);
    try {
      const braked = await webhook(incoming("pc-rm-brake", num(201)));
      expect(braked.status).toBe(200);
      expect(instructions(braked).some((i) => i["kind"] === "gather_speech" || i["kind"] === "transfer")).toBe(false);
      expect(await row("SELECT state FROM telephony_call_sessions WHERE provider_call_id = 'pc-rm-brake'")).toEqual({ state: "callback_pending" });
      const denied = await act(owner, "enqueue_call", { number_id: numberId, recipient: num(202), purpose: "transactional", purpose_basis: "order_or_agreement_followup", text: "Hei igjen." }, "jx5arm-enqueue-02");
      expect({ status: denied.status, reason: denied.body["reason"] }, JSON.stringify(denied.body)).toEqual({ status: 403, reason: "kill_switch_active" });
      expect(await row("SELECT 1 FROM telephony_call_sessions WHERE direction = 'outbound' AND state = 'queued'")).toBeUndefined();
    } finally {
      await admin.query("DELETE FROM owner_control_state WHERE control_kind = 'kill_switch'");
    }
  });

  it("nabostrømmene virker som før med flagget PÅ, og loggen bærer verken numre, manus eller ytringer", async () => {
    for (const path of ["/value/query", "/control/centers"]) {
      const r = await post(path, { grant_token: owner.token });
      expect(r.status, `${path}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
    }
    const logs = api.log();
    for (const secretOrNumber of [NUMBER.slice(3), TRANSFER.slice(3), RECIPIENT.slice(3), "avtalen", "brenner"]) expect(logs, "lekkasje i logg").not.toContain(secretOrNumber);
    const audit = JSON.stringify((await admin.query("SELECT reason, payload FROM audit_events")).rows);
    for (const value of [NUMBER.slice(3), RECIPIENT.slice(3), "avtalen", "brenner"]) expect(audit, "lekkasje i revisjon").not.toContain(value);
  });
});

describe("flagg AV og PÅ uten enforce: ingen ruter og ingen spor", () => {
  const off = async (extra: Record<string, string>): Promise<void> => {
    const quiet = await startApi(extra);
    try {
      expect(quiet.log()).not.toContain('"msg":"telephony_enabled"');
      const before = { sessions: await count("telephony_call_sessions"), numbers: await count("telephony_numbers") };
      // Grant-tokenet fra den første prosessen er ikke gyldig her; ruten finnes uansett ikke (404 før identiteten).
      expect((await post("/telephony/action", { grant_token: owner.token, action: "list_calls", parameters: {} }, quiet.base)).status).toBe(404);
      expect((await webhook(incoming("pc-rm-off", num(300)), { base: quiet.base })).status).toBe(404);
      expect({ sessions: await count("telephony_call_sessions"), numbers: await count("telephony_numbers") }).toEqual(before);
      if (extra["JARVIS_TELEPHONY"] === "on") expect(quiet.log()).toContain("stepup_binding_not_enforced");
    } finally {
      await quiet.stop();
    }
  };

  it("AV (standard)", async () => {
    await off({ JARVIS_STEPUP_CHANNEL_BINDING: "enforce" });
  }, 240_000);

  it("PÅ uten JARVIS_STEPUP_CHANNEL_BINDING=enforce", async () => {
    const env = onEnv();
    delete env["JARVIS_STEPUP_CHANNEL_BINDING"];
    await off(env);
  }, 240_000);
});

describe("oppstart: sveipet og produksjonsvernet er koblet i main.ts", () => {
  it("en rad som var forfalt før oppstarten avsluttes av oppstartens sveip (uten at noen rører den)", async () => {
    // Stopp den første prosessen (den sveiper på intervall), la tilbakeringingen fra brems-testen gå ut på tid, og start på nytt mot samme database.
    await api.stop();
    expect(await row("SELECT state FROM telephony_call_sessions WHERE provider_call_id = 'pc-rm-brake'")).toEqual({ state: "callback_pending" });
    // Tidsreise i oppsettet: utløsere (historikkvakten) hoppes over i NØYAKTIG denne transaksjonen; alt sveipet gjør etterpå går gjennom dem.
    const setup = await admin.connect();
    try {
      await setup.query("BEGIN");
      await setup.query("SET LOCAL session_replication_role = replica");
      await setup.query("UPDATE telephony_call_sessions SET expires_at = now() - interval '1 hour' WHERE provider_call_id = 'pc-rm-brake'");
      await setup.query("COMMIT");
    } finally {
      setup.release();
    }
    const restarted = await startApi(onEnv());
    try {
      let state: unknown;
      for (let attempt = 0; attempt < 80 && state !== "expired"; attempt += 1) {
        await new Promise((r) => setTimeout(r, 250));
        state = (await row("SELECT state FROM telephony_call_sessions WHERE provider_call_id = 'pc-rm-brake'"))?.["state"];
      }
      expect(await row("SELECT state, end_reason, remote_e164 FROM telephony_call_sessions WHERE provider_call_id = 'pc-rm-brake'")).toEqual({ state: "expired", end_reason: "callback_expired", remote_e164: null });
    } finally {
      await restarted.stop();
    }
  }, 240_000);

  it("egne numre gjelder i ALLE eierens tenants: main.ts gir telefonien hele eierlisten", async () => {
    // Et tjenestenummer i en annen eier-tenant (satt inn direkte: eieren har ingen enhet der i denne riggen).
    const foreign = num(900);
    await admin.query("INSERT INTO telephony_numbers (number_id, tenant_id, memory_space_id, e164, created_by_person_id, session_id) VALUES ($1, $2, 'personal', $3, $4, 's-jx5arm-setup')",
      [`tnu_${"b".repeat(26)}`, T_OTHER, foreign, P_OWNER]);
    api = await startApi({ ...onEnv(), JARVIS_OWNER_EXTRA_TENANTS: T_OTHER });
    await authorizeWeb(owner);
    const looped = await act(owner, "configure_number", { number_id: numberId, transfer_e164: foreign });
    expect(looped.status, JSON.stringify(looped.body)).not.toBe(200);
    expect(JSON.stringify(looped.body)).toContain("telephony_transfer_is_own_number");
    expect(await row("SELECT transfer_e164 FROM telephony_numbers WHERE number_id = $1", [numberId])).toEqual({ transfer_e164: TRANSFER });
  }, 240_000);

  it("den falske leverandøren nektes i produksjon: oppstarten feiler", async () => {
    await expect(startApi({ ...onEnv(), JARVIS_ENV: "production" })).rejects.toThrow("ikke tillatt i produksjon");
  }, 240_000);
});
