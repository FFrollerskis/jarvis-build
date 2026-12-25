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
import { signDeviceProof } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-SECFIX6 (kobling): sammensetningen i `apps/api/src/main.ts` kjøres som en EKTE prosess (ekte Postgres som app-rolle uten RLS-omgåelse, ekte HTTP, ekte enhetsbevis via `/devices/challenge`
 * + `/session/authorize` og `/voice/session/authorize`), og eier-grensene bevises gjennom de faktiske rutene. De øvrige `secfix6-*`-testene viser hver grense på en del (lett rute-sele, ekte gateway mot database,
 * kildepinner); bare denne viser at `main.ts` faktisk kobler dem sammen. Koblingen som bærer mest har en egen rød-test:
 *  - `credentialBinding` på produksjonsgatewayen: uten den har `owner_only` ingen virkning, og et medlem i eierens tenant leser eier-lesingene (eier-lesingstestene under feiler da).
 *  - eier-predikatet til samtalemotoren (`isOwnerIdentity`): budsjettstoppen viser månedsforbruket til eieren og aldri til et medlem.
 * Jobbstatus i hurtigbanen er person-avgrenset også for eieren (WP-SECFIX5), så `mayReadAllTasks`-koblingen på `TaskService` har ingen rute her; den er festet som kilde i `e1-review-m3-owner-gate`.
 * Fire identiteter: eieren på web (signert), eieren via tale (signert, kanalen er ikke en step-up-kanal), et medlem i SAMME tenant (web, signert) og en person i en ANNEN tenant (web, signert).
 * Hermetisk: prosessen får kun databasen på loopback og selv-valgte JARVIS_*-variabler (ingen leverandør-nøkler, ingen tokens, ingen proxy), og ingen verdi her ligner en hemmelighet (alt sammensettes ved kjøring).
 * Auth-rutene har en per-IP-grense (30 per minutt per sti) som ikke kan overstyres via miljøet; testen holder seg langt under den.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_sf6rm_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const T_MAIN = "tenant-sf6rm-main";
const T_OTHER = "tenant-sf6rm-other";
const P_OWNER = "person-sf6rm-owner";
const P_MEMBER = "person-sf6rm-member";
const P_OTHER = "person-sf6rm-other";
const COST_MODEL = "vis1-skymodell";
const MAINT_REASON = "vis1-vedlikeholdsnotat";

let stopPg: (() => Promise<void>) | undefined;
let pgInstance: InstanceType<typeof EmbeddedPostgres>;
let child: ChildProcess | undefined;
let admin: pg.Pool;
let baseUrl = "";
let logText = "";

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();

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

interface Reply { status: number; body: Record<string, unknown> }

async function post(path: string, body: unknown): Promise<Reply> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    parsed = { unparsed: true };
  }
  return { status: res.status, body: parsed };
}

interface Principal { label: string; person: string; tenant: string; device: string; keys: KeyPair; token: string; strength: unknown; channel: unknown }
const principal = (label: string, person: string, tenant: string, device: string, keys: KeyPair = newKeys()): Principal => ({ label, person, tenant, device, keys, token: "", strength: undefined, channel: undefined });
const owner = principal("eier (web, signert)", P_OWNER, T_MAIN, "dev-sf6rm-owner");
const ownerVoice = principal("eier (tale, signert)", P_OWNER, T_MAIN, "dev-sf6rm-owner", owner.keys);
const member = principal("medlem i samme tenant (web, signert)", P_MEMBER, T_MAIN, "dev-sf6rm-member");
const other = principal("person i en annen tenant (web, signert)", P_OTHER, T_OTHER, "dev-sf6rm-other");
const everyone = [owner, ownerVoice, member, other];

function adopt(p: Principal, r: Reply): void {
  const grant = r.body["grant"] as { grant_token?: string; auth_strength?: unknown; channel?: unknown } | undefined;
  p.token = grant?.grant_token ?? "";
  p.strength = grant?.auth_strength;
  p.channel = grant?.channel;
}

async function authorizeWeb(p: Principal): Promise<void> {
  const issued = await post("/devices/challenge", { device_id: p.device, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(p.keys.privateKey, { purpose: "session", challenge });
  adopt(p, await post("/session/authorize", { channel: "web", person_id: p.person, tenant_id: p.tenant, device_id: p.device, memory_space: "personal", device_proof: { challenge, signature } }));
}

async function authorizeVoice(p: Principal): Promise<void> {
  const issued = await post("/devices/challenge", { device_id: p.device, purpose: "voice_session" });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof(p.keys.privateKey, { purpose: "voice_session", challenge });
  adopt(p, await post("/voice/session/authorize", { person_id: p.person, tenant_id: p.tenant, device_id: p.device, memory_space: "personal", device_proof: { challenge, signature } }));
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf6rm-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgInstance = leased.postgres;
  const pgPort = leased.port;
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();

  const db = "jarvis_sf6rm_main";
  await pgInstance.createDatabase(db);
  admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: db, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_MAIN}','Main','person'), ('${T_OTHER}','Other','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}','Owner'), ('${P_MEMBER}','Member'), ('${P_OTHER}','Other') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${P_OWNER}','${T_MAIN}','owner'), ('${P_MEMBER}','${T_MAIN}','member'), ('${P_OTHER}','${T_OTHER}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf6rm-a','${T_MAIN}','personal'), ('sp-sf6rm-b','${T_OTHER}','personal') ON CONFLICT DO NOTHING;
  `);
  // Seed-radene skrives av migreringssteget i drift, ikke av `main.ts`: samme funksjon her, så testen har de ekte, nøkkelløse radene.
  await seedOwner(admin, { tenant_id: T_MAIN, owner_person_id: P_OWNER, owner_display_name: "Owner" });
  // Kostnad og vedlikeholdsnotat i eierens tenant (WP-VIS1): det lesingene under viser eieren og aldri andre.
  await admin.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose) VALUES ($1, 'model:anthropic', 12345, 'anthropic', $2, 'CHAT')", [T_MAIN, COST_MODEL]);
  await admin.query("INSERT INTO connector_maintenance_log (tenant_id, connector_id, event_kind, minutes, reason, recorded_by) VALUES ($1, 'github', 'manual_fix', 17, $2, 'test')", [T_MAIN, MAINT_REASON]);
  for (const p of [owner, member, other]) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
      [p.device, p.tenant, p.person, pemOf(p.keys.publicKey)]
    );
  }
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: db,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: T_MAIN,
    JARVIS_OWNER_PERSON_ID: P_OWNER,
    JARVIS_OWNER_NAME: "Owner",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
    JARVIS_VOICE_GATEWAY_HOSTS: "voice.sf6rm.example:3020",
    // Lave budsjettgrenser: eierens tenant (12 345 øre) er over hardgrensen, så budsjettstoppen kan leses gjennom den ekte sammensetningen.
    JARVIS_COST_WARN_ORE: "1000",
    JARVIS_COST_APPROVAL_ORE: "10000",
    JARVIS_COST_HARD_LIMIT_ORE: "10000",
    JARVIS_API_PORT: port
  };
  child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd: await mkdtemp(join(tmpdir(), "jarvis-sf6rm-")), stdio: ["ignore", "pipe", "pipe"] });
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
  while (!logText.includes("jarvis-api listening") && exited === undefined && Date.now() - started < 200_000) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!logText.includes("jarvis-api listening")) throw new Error(`api startet ikke (exit ${String(exited)}):\n${logText.slice(-2500)}`);
  baseUrl = `http://127.0.0.1:${port}`;
  await authorizeWeb(owner);
  await authorizeVoice(ownerVoice);
  await authorizeWeb(member);
  await authorizeWeb(other);
}, 420_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((done) => {
      child!.once("exit", () => done());
      child!.kill("SIGTERM");
      setTimeout(() => child!.kill("SIGKILL"), 5_000).unref();
    });
  }
  await admin?.end();
  await stopPg?.();
}, 120_000);

const contract = (p: Principal, over: Record<string, unknown>, data: Record<string, unknown>): Record<string, unknown> => ({
  task_id: `task-sf6rm-${randomBytes(4).toString("hex")}`, owner_person_id: p.person, tenant_id: p.tenant, goal: "kobling", acceptance_criteria: ["ok"],
  input: { data, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [],
  agent_profile: "executive", model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 2, ...over
});

const slim = (r: Reply): { status: number; error: unknown; reason: unknown } => ({ status: r.status, error: r.body["error"], reason: r.body["reason"] });

describe("ekte main.ts: eier-grensene virker gjennom den faktiske sammensetningen, med ekte enhetsbevis", () => {
  it("alle fire identiteter har fått en egen, signert grant (webøktene har kanal web; taleøkten skilles av step-up-testene under)", () => {
    for (const p of everyone) {
      expect(typeof p.token, p.label).toBe("string");
      expect(p.token.length, p.label).toBeGreaterThan(0);
      expect(p.strength, p.label).toBe("signed");
    }
    expect([owner.channel, member.channel, other.channel]).toEqual(["web", "web", "web"]);
    expect(new Set(everyone.map((p) => p.token)).size).toBe(everyone.length);
  });

  it("eier-lesingene (executive): eieren får svaret på web og tale, et medlem i samme tenant og en annen tenants person får den faste `owner_only`-avvisningen", async () => {
    for (const action of ["get_connector_status", "get_control_surface_status"]) {
      for (const p of [owner, ownerVoice]) {
        const r = await post("/executive/query", { grant_token: p.token, action, parameters: {} });
        expect({ action, who: p.label, status: r.status, ok: r.body["ok"] }, `${action} ${p.label}`).toEqual({ action, who: p.label, status: 200, ok: true });
      }
      for (const p of [member, other]) {
        const r = await post("/executive/query", { grant_token: p.token, action, parameters: {} });
        expect({ action, who: p.label, status: r.status, ok: r.body["ok"], reason: r.body["reason"] }, `${action} ${p.label}`).toMatchObject({ action, who: p.label, status: 403, reason: "owner_only" });
        expect(r.body["data"], `${action} ${p.label}: ingen data`).toBeUndefined();
      }
    }
  });

  it("verdirapporten (dashbord-ruten): eieren får rapporten på web og tale, medlem og annen tenant får `owner_only` uten innhold", async () => {
    for (const p of [owner, ownerVoice]) {
      const r = await post("/value/query", { grant_token: p.token });
      expect({ who: p.label, status: r.status, hasData: typeof r.body["data"] === "object" && r.body["data"] !== null }, p.label).toEqual({ who: p.label, status: 200, hasData: true });
    }
    for (const p of [member, other]) {
      const r = await post("/value/query", { grant_token: p.token });
      expect(slim(r), p.label).toEqual({ status: 403, error: "tool_denied", reason: "owner_only" });
      expect(r.body, p.label).not.toHaveProperty("data");
    }
  });

  it("kostnads- og vedlikeholdslesingene (dashbord-ruten): eieren får tallene på web og tale, medlem og annen tenant får `owner_only` uten innhold", async () => {
    for (const [action, sentinel] of [["get_cost_overview", COST_MODEL], ["list_connector_maintenance", MAINT_REASON]] as const) {
      for (const p of [owner, ownerVoice]) {
        const r = await post("/runrate/query", { grant_token: p.token, action });
        expect({ action, who: p.label, status: r.status }, JSON.stringify(r.body)).toEqual({ action, who: p.label, status: 200 });
        expect(JSON.stringify(r.body), `${action} ${p.label}`).toContain(sentinel);
      }
      for (const p of [member, other]) {
        const r = await post("/runrate/query", { grant_token: p.token, action });
        expect(slim(r), `${action} ${p.label}`).toEqual({ status: 403, error: "tool_denied", reason: "owner_only" });
        expect(r.body, `${action} ${p.label}`).not.toHaveProperty("data");
      }
    }
  });

  it("«hva koster du» i chatten: eieren får tallene, medlem og annen tenant får den faste «kan ikke lese» uten tall eller navn", async () => {
    const ask = async (p: Principal): Promise<string> => {
      const r = await post("/chat", { grant_token: p.token, message: "hva koster du" });
      expect(r.status, `${p.label} chat`).toBe(200);
      return String(r.body["reply"]);
    };
    for (const p of [owner, ownerVoice]) expect(await ask(p), p.label).toContain("Modellkostnad:");
    for (const p of [member, other]) expect(await ask(p), p.label).toBe("Jeg kan ikke lese kostnadene akkurat nå, så jeg vil ikke gjette på hva jeg koster.");
  });

  it("budsjettstopp i chatten (eierens månedsforbruk): eieren får beløpet, et medlem i samme tenant får samme melding uten beløp", async () => {
    const ask = async (p: Principal): Promise<string> => {
      const r = await post("/chat", { grant_token: p.token, message: "fortell meg en vits" });
      expect(r.status, `${p.label} chat`).toBe(200);
      return String(r.body["reply"]);
    };
    expect(await ask(owner)).toContain("Månedsbudsjettet (hardgrense) er brukt opp (123 kr).");
    const limited = await ask(member);
    expect(limited).toContain("Månedsbudsjettet (hardgrense) er brukt opp.");
    expect(limited).not.toMatch(/\d/);
  });

  it("kontroll: en lesing som ikke er eier-kun (`get_attention_queue`) gir alle fire sin egen kø (flagget er ikke en generell sperre)", async () => {
    for (const p of everyone) {
      const r = await post("/executive/query", { grant_token: p.token, action: "get_attention_queue", parameters: {} });
      expect({ who: p.label, status: r.status, ok: r.body["ok"] }).toEqual({ who: p.label, status: 200, ok: true });
    }
  });

  it("gjenopptak av infrastrukturen (`/infra/resume`): eieren på web går gjennom, eieren på tale får step-up-avvisning, medlem og annen tenant avvises", async () => {
    const results = new Map<string, { status: number; error: unknown; reason: unknown }>();
    for (const p of everyone) results.set(p.label, slim(await post("/infra/resume", { grant_token: p.token, reason: "kobling" })));
    expect(results.get(owner.label)?.status).toBe(200);
    // taleøkten er signert, men kanalen er ikke en step-up-kanal (bindingen er på i prosessen)
    expect(results.get(ownerVoice.label)).toMatchObject({ status: 403, error: "step_up_required", reason: expect.stringContaining("channel_voice_not_allowed") });
    expect(results.get(member.label)).toMatchObject({ status: 403, error: "owner_control_unauthorized" });
    expect(results.get(other.label)).toMatchObject({ status: 403, error: "owner_control_unauthorized" });
  });

  it("jobbinnsending: en verktøyjobb med skrivende allowlist krever eier og step-up (også med en sann, ikke-boolsk `tools`), en ren prompt-jobb krever kun grant", async () => {
    const written: string[] = [];
    const submit = async (p: Principal, over: Record<string, unknown>, data: Record<string, unknown>): Promise<Reply> => {
      const c = contract(p, over, data);
      const r = await post("/tasks/submit", { grant_token: p.token, contract: c });
      if (r.status === 200) written.push(c["task_id"] as string);
      return r;
    };
    for (const tools of [true, 1, "yes"]) {
      const write = { allowed_tools: ["github.create_pr"] };
      expect(slim(await submit(member, write, { prompt: "hei", tools })), `member tools=${String(tools)}`).toMatchObject({ status: 403, error: "owner_required" });
      expect(slim(await submit(other, write, { prompt: "hei", tools })), `other tools=${String(tools)}`).toMatchObject({ status: 403, error: "owner_required" });
      expect(slim(await submit(ownerVoice, write, { prompt: "hei", tools })), `voice tools=${String(tools)}`).toMatchObject({ status: 403, error: "step_up_required" });
    }
    expect(written, "ingen avvist innsending er lagret").toEqual([]);
    expect((await submit(owner, { allowed_tools: ["github.create_pr"] }, { prompt: "hei", tools: true })).status, "eier på web").toBe(200);
    for (const p of everyone) expect((await submit(p, {}, { prompt: "hei" })).status, `prompt-jobb ${p.label}`).toBe(200);
    const rows = await admin.query("SELECT task_id FROM tasks WHERE task_id = ANY($1::text[])", [written]);
    expect(rows.rowCount, "kun de godtatte innsendingene ligger i køen").toBe(written.length);
    expect(written).toHaveLength(5);
  });

  it("hendelsesjournalen: bevis og diagnose krever eier (medlem og annen tenant avvises), eieren passerer porten (og stoppes først av at hendelsen ikke finnes)", async () => {
    for (const p of [member, other]) {
      const evidence = await post("/incidents/evidence/add", { grant_token: p.token, incident_id: "inc-sf6rm", source_type: "owner_observation", summary: "observert", observed_at: new Date().toISOString() });
      expect(slim(evidence), `bevis ${p.label}`).toMatchObject({ status: 403, error: "owner_required" });
      const diagnosis = await post("/incidents/diagnosis/create", { grant_token: p.token, incident_id: "inc-sf6rm", conclusion: "konklusjon", source: "owner" });
      expect(slim(diagnosis), `diagnose ${p.label}`).toMatchObject({ status: 403, error: "owner_required" });
    }
    for (const p of [owner, ownerVoice]) {
      const evidence = await post("/incidents/evidence/add", { grant_token: p.token, incident_id: "inc-sf6rm", source_type: "owner_observation", summary: "observert", observed_at: new Date().toISOString() });
      expect(slim(evidence), `bevis ${p.label}`).toMatchObject({ status: 400, error: "evidence_rejected", reason: "incident_not_found" });
      const diagnosis = await post("/incidents/diagnosis/create", { grant_token: p.token, incident_id: "inc-sf6rm", conclusion: "konklusjon", source: "owner" });
      expect(slim(diagnosis), `diagnose ${p.label}`).toMatchObject({ status: 400, error: "diagnosis_rejected", reason: "incident_not_found" });
    }
    // aktøren kan aldri oppgis i kroppen, heller ikke av eieren
    const forged = await post("/incidents/evidence/add", { grant_token: owner.token, incident_id: "inc-sf6rm", source_type: "owner_observation", summary: "observert", observed_at: new Date().toISOString(), asserted_by: "system" });
    expect(slim(forged)).toMatchObject({ status: 400, error: "malformed_request", reason: "unknown_field" });
  });

  it("docker-mutasjon via kjørerutinen: eieren på tale får step-up-avvisning, medlem og annen tenant avvises før noe journalføres", async () => {
    const before = Number((await admin.query("SELECT count(*)::int AS n FROM infra_executions")).rows[0]?.n ?? 0);
    const body = (p: Principal): Record<string, unknown> => ({ grant_token: p.token, target: "sf6rm-target", action: "stop_container", idempotency_key: `sf6rm-${randomBytes(4).toString("hex")}` });
    expect(slim(await post("/infra/execution/mutate", body(ownerVoice)))).toMatchObject({ status: 403, error: "step_up_required" });
    expect(slim(await post("/infra/execution/mutate", body(member)))).toMatchObject({ status: 403, error: "owner_required" });
    expect(slim(await post("/infra/execution/mutate", body(other)))).toMatchObject({ status: 403, error: "owner_required" });
    const after = Number((await admin.query("SELECT count(*)::int AS n FROM infra_executions")).rows[0]?.n ?? 0);
    expect(after, "ingen avvist forsøk er journalført").toBe(before);
  });

  it("jobbstatus i hurtigbanen: hver person leser bare egne jobber, også eieren; en annens jobb (samme eller annen tenant) svarer som en som ikke finnes", async () => {
    const memberJob = contract(member, {}, { prompt: "medlemmets jobb" });
    const ownerJob = contract(owner, {}, { prompt: "eierens jobb" });
    expect((await post("/tasks/submit", { grant_token: member.token, contract: memberJob })).status).toBe(200);
    expect((await post("/tasks/submit", { grant_token: owner.token, contract: ownerJob })).status).toBe(200);
    const status = async (p: Principal, job: Record<string, unknown>): Promise<string> => {
      const r = await post("/chat", { grant_token: p.token, message: `jobbstatus ${String(job["task_id"])}` });
      expect(r.status, `${p.label} chat`).toBe(200);
      return String(r.body["reply"]);
    };
    expect(await status(owner, ownerJob), "eieren leser sin egen jobb").toContain(`Jobb ${String(ownerJob["task_id"])}:`);
    expect(await status(owner, memberJob), "eieren leser ikke medlemmets jobb i chatten").toBe("Fant ikke jobben: task_not_found");
    expect(await status(member, memberJob), "medlemmet leser sin egen jobb").toContain(`Jobb ${String(memberJob["task_id"])}:`);
    expect(await status(member, ownerJob), "medlemmet leser eierens jobb").toBe("Fant ikke jobben: task_not_found");
    expect(await status(other, memberJob), "annen tenant leser medlemmets jobb").toBe("Fant ikke jobben: task_not_found");
    expect(await status(other, ownerJob), "annen tenant leser eierens jobb").toBe("Fant ikke jobben: task_not_found");
  });

  it("prosessloggen har ingen uventede feil og ingen nettverksfeil (hermetisk: bare databasen på loopback)", () => {
    expect(logText.length).toBeGreaterThan(0);
    expect(logText).not.toMatch(/route_unhandled_error|uncaught|unhandled/i);
    expect(logText).not.toMatch(/ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED/);
  });
});
