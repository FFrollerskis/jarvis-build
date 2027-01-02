import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signApproval, type SignedApproval } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { CONTROL_CENTER_FLAGS } from "../src/control-center/shared.ts";
import { empireConnectorCatalog } from "../src/empire-catalog.ts";
import { reconcileAfterConnectionCommand } from "../src/empire-tier-cli.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-MCE1 FLYTTEST (HF4 Empire del a): den EKTE sammensetningen. `main.ts` startes som egen prosess mot ekte Postgres med en NOSUPERUSER-runtimerolle, medlemskap v2 og `JARVIS_EMPIRE=on`; eier-CLI-ene
 * (`connections-main.ts`, `empire-tier-main.ts`) kjøres som egne prosesser mot samme database. Ingen leverandør kalles (tilkoblingsregisteret er kun metadata).
 *
 *  F1  les: tildeling (nivå = gulv) fra ekte inventar, idempotent, revidert, `no-store`;
 *  F2  eierens klasse D-endring med signert godkjenning: epoke, hendelse, revisjon, forbrukt godkjenning;
 *  F3  uten godkjenning / feil signatar / feil tenant / andre parametre / utløpt / forfalsket signatur: nektet, ingenting skrevet;
 *  F4  gjenbruk (replay) av en godkjenning avvises selv om endringen ellers ville vært gyldig;
 *  F5  under gulvet nektes selv MED godkjenning, og godkjenningen forbrukes ikke;
 *  F6  ny tilkobling via den EKTE CLI-en hever nivået automatisk; en endring signert mot det gamle inventaret avvises uten å forbrukes;
 *  F7  virksomhet A og B er isolert; ikke-eier, ekstern virksomhet, identitetsfelt og talekanal nektes;
 *  F8  Sikkerhet-senteret viser nivået (og ikke for eierens personlige tenant);
 *  F9  kill switch nekter endringen (godkjenningen forbrukes ikke), lesingen virker og bærer `kill_switch`;
 *  F10 en suspendert virksomhet kan ikke endres;
 *  F11 eier-CLI-en: status, dry-run uten skriving, --confirm, og AV = ingen databasetilgang;
 *  F12 FLAGG AV: rutene finnes ikke (404), ingen senterseksjon, ingen skriving, øvrige seksjoner uendret; ugyldig verdi og manglende medlemskap v2 nekter oppstart.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OT = "tenant-mce-own";
const BA = "tenant-mce-a";
const BB = "tenant-mce-b";
const XT = "tenant-mce-x";
const OWNER = "person-mce-owner";
const MEMBER = "person-mce-member";
const STRANGER = "person-mce-stranger";
const RT_USER = "jarvis_mce_rt";
const RT_PASSWORD = "mce-runtime-pw-123456";
const DB_NAME = "jarvis_mce";

interface Subject { device_id: string; person_id: string; tenant_id: string; memory_space: string }
const S = {
  home: { device_id: "dev-mce-own", person_id: OWNER, tenant_id: OT, memory_space: "personal" },
  a: { device_id: "dev-mce-a", person_id: OWNER, tenant_id: BA, memory_space: "personal" },
  b: { device_id: "dev-mce-b", person_id: OWNER, tenant_id: BB, memory_space: "personal" },
  member: { device_id: "dev-mce-member", person_id: MEMBER, tenant_id: BA, memory_space: "personal" },
  external: { device_id: "dev-mce-x", person_id: STRANGER, tenant_id: XT, memory_space: "personal" }
} as const satisfies Record<string, Subject>;
const keys: Record<string, TestDeviceKey> = Object.fromEntries(Object.values(S).map((s) => [s.device_id, generateDeviceKey()]));

const BASE_FLAGS: Record<string, string> = {
  ...Object.fromEntries(Object.values(CONTROL_CENTER_FLAGS).map((flag) => [flag, "on"])),
  JARVIS_MC_MEMBERSHIP_V2: "true",
  JARVIS_OWNER_EXTRA_TENANTS: `${BA},${BB}`
};
const FLAGS_ON: Record<string, string> = { ...BASE_FLAGS, JARVIS_EMPIRE: "on" };

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
const procs: Proc[] = [];
const grants = new Map<string, string>();

class Proc {
  log = "";
  constructor(readonly name: string, readonly child: ChildProcess, readonly url: string) {}
  get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
  async stop(): Promise<void> {
    if (this.exited) return;
    await new Promise<void>((done) => {
      this.child.once("exit", () => done());
      this.child.kill("SIGKILL");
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
    JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "pw",
    JARVIS_TENANT_ID: OT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Flow",
    ...extra
  };
}

async function startApi(name: string, flags: Record<string, string>): Promise<Proc> {
  const port = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), `jarvis-mce-${name}-`));
  return new Promise<Proc>((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env: envFor({ ...flags, JARVIS_API_PORT: String(port) }), cwd, stdio: ["ignore", "pipe", "pipe"] });
    const proc = new Proc(name, child, `http://127.0.0.1:${port}`);
    procs.push(proc);
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`${name}: timeout:\n${proc.log.slice(-3000)}`)); }, 150_000);
    let ready = false;
    const onData = (buf: Buffer): void => {
      proc.log = (proc.log + buf.toString()).slice(-400_000);
      if (!ready && proc.log.includes("jarvis-api listening")) {
        ready = true;
        clearTimeout(timer);
        ok(proc);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      if (!ready) { clearTimeout(timer); fail(new Error(`${name} avsluttet (exit ${code}):\n${proc.log.slice(-3000)}`)); }
    });
  });
}

/** Kjører en prosess til den avslutter (CLI-er og oppstartsavslag). */
async function run(file: string, args: readonly string[], flags: Record<string, string>, timeoutMs = 120_000): Promise<{ code: number | null; out: string }> {
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-mce-cli-"));
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", file), ...args], { env: envFor(flags), cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`${file}: timeout:\n${out.slice(-3000)}`)); }, timeoutMs);
    child.stdout?.on("data", (b: Buffer) => { out += b.toString(); });
    child.stderr?.on("data", (b: Buffer) => { out += b.toString(); });
    child.on("exit", (code) => { clearTimeout(timer); ok({ code, out }); });
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Resp { status: number; body: Record<string, any>; cacheControl: string | null }
async function grantOf(url: string, who: Subject, channel: string): Promise<string> {
  const cacheKey = `${url}|${who.device_id}|${channel}`;
  const hit = grants.get(cacheKey);
  if (hit !== undefined) return hit;
  const token = await mintGrant(url, { ...who, channel }, keys[who.device_id] as TestDeviceKey);
  grants.set(cacheKey, token);
  return token;
}
async function post(proc: Proc, path: string, body: Record<string, unknown>, as: Subject | null = S.a, channel = "web"): Promise<Resp> {
  const grant_token = as === null ? undefined : await grantOf(proc.url, as, channel);
  const res = await fetch(`${proc.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(grant_token !== undefined ? { grant_token } : {}), ...body }) });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try { parsed = text.length > 0 ? (JSON.parse(text) as Record<string, any>) : {}; } catch { parsed = { __raw: text }; }
  return { status: res.status, body: parsed, cacheControl: res.headers.get("cache-control") };
}
interface Item { id: string; status: string; detail_no?: string; facts?: Record<string, any> }
interface Section { id: string; items: Item[] }
async function securityCenter(proc: Proc, as: Subject): Promise<Section[]> {
  const r = await post(proc, "/control/center", { center: "security" }, as);
  expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
  return r.body["data"]["report"]["sections"] as Section[];
}
/* eslint-enable @typescript-eslint/no-explicit-any */

type Tier = "T1" | "T2" | "T3" | "T4";
interface ViewData { resolved: boolean; lifecycle: string; effective_tier: Tier; floor: Tier; inventory_digest: string; floor_reasons: string[]; stored: { tier: Tier; tier_epoch: number; assigned_by_kind: string; approval_ref: string | null } }
const viewOf = async (proc: Proc, as: Subject = S.a): Promise<{ outcome: string; data: ViewData }> => {
  const r = await post(proc, "/empire/tier", {}, as);
  expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
  return { outcome: r.body["outcome"] as string, data: r.body["data"] as ViewData };
};

interface Change { from_tier: Tier; to_tier: Tier; inventory_digest: string; tier_epoch: number }
function approve(change: Change, options: { tenant?: string; device?: string; person?: string; signedFor?: Partial<Change>; key?: TestDeviceKey; issuedAt?: string; ttlMs?: number; nonce?: string } = {}): SignedApproval {
  const tenant = options.tenant ?? BA;
  const device = options.device ?? (tenant === BB ? S.b.device_id : S.a.device_id);
  const person = options.person ?? OWNER;
  const key = options.key ?? (keys[device] as TestDeviceKey);
  return signApproval(key.privateKey, {
    tool_id: "empire_tier", action: "set_tier", tenant_id: tenant, person_id: OWNER, approver_person_id: person, approving_device_id: device,
    nonce: options.nonce ?? `mce-nonce-${randomBytes(12).toString("hex")}`,
    parameters: { tenant_id: tenant, ...change, ...options.signedFor },
    ...(options.issuedAt !== undefined ? { issued_at: options.issuedAt } : {}),
    ttl_ms: options.ttlMs ?? 60_000
  });
}
const changeTier = (proc: Proc, change: Change, approval?: SignedApproval, as: Subject = S.a, channel = "web"): Promise<Resp> =>
  post(proc, "/empire/tier/change", { ...change, ...(approval !== undefined ? { approval } : {}) }, as, channel);

const scalar = async (sql: string, params: unknown[] = []): Promise<number> => Number((await admin.query(sql, params)).rows[0]?.n ?? 0);
const tierRow = async (tenant: string): Promise<{ tier: Tier; tier_epoch: number; assigned_by_kind: string } | undefined> =>
  (await admin.query("SELECT tier, tier_epoch::int AS tier_epoch, assigned_by_kind FROM entity_security_tiers WHERE tenant_id = $1", [tenant])).rows[0];
const events = async (tenant: string): Promise<Array<{ kind: string; from_tier: Tier | null; to_tier: Tier; tier_epoch: number; source: string; approval_ref: string | null }>> =>
  (await admin.query("SELECT kind, from_tier, to_tier, tier_epoch::int AS tier_epoch, source, approval_ref FROM entity_security_tier_events WHERE tenant_id = $1 ORDER BY event_id", [tenant])).rows;
const empireAudits = async (tenant: string): Promise<Array<{ type: string; decision: string; reason: string; person_id: string }>> =>
  (await admin.query("SELECT type, decision, reason, person_id FROM audit_events WHERE tenant_id = $1 AND tool_id = 'empire_tier' ORDER BY audit_id", [tenant])).rows;
const nonceUsed = async (approval: SignedApproval): Promise<boolean> => (await scalar("SELECT count(*) AS n FROM approvals WHERE nonce = $1", [approval.nonce])) > 0;
const snapshot = async () => ({
  rows: (await admin.query("SELECT tenant_id, tier, tier_epoch::int AS tier_epoch FROM entity_security_tiers ORDER BY tenant_id")).rows,
  events: await scalar("SELECT count(*) AS n FROM entity_security_tier_events"),
  audits: await scalar("SELECT count(*) AS n FROM audit_events WHERE tool_id = 'empire_tier'"),
  approvals: await scalar("SELECT count(*) AS n FROM approvals WHERE tool_id = 'empire_tier'")
});

let api: Proc;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mce-flow-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB_NAME);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB_NAME, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [OT]);
  for (const t of [BA, BB, XT]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  for (const p of [OWNER, MEMBER, STRANGER]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [p]);
  for (const [p, t, role] of [[OWNER, OT, "owner"], [OWNER, BA, "owner"], [MEMBER, BA, "member"], [OWNER, BB, "owner"], [STRANGER, XT, "owner"]] as const) {
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [p, t, role]);
  }
  for (const [t, owner] of [[BA, OWNER], [BB, OWNER], [XT, STRANGER]] as const) {
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, $2, $3)", [`org-${t}`, t, owner]);
  }
  for (const t of [OT, BA, BB, XT]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`msp-${t}`, t]);
  for (const s of Object.values(S)) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [s.device_id, s.tenant_id, s.person_id, keys[s.device_id]?.publicKeyPem]);
  }
  api = await startApi("api-on", FLAGS_ON);
}, 420_000);

afterAll(async () => {
  for (const p of procs) await p.stop();
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("F0: api-prosessen kommer opp med JARVIS_EMPIRE=on", () => {
  it("logger at laget er koblet, ruten finnes (POST uten grant er 401) og GET finnes ikke", async () => {
    expect(api.log).toContain("empire_tier_enabled");
    expect(api.log).not.toContain("startup_failed");
    expect((await post(api, "/empire/tier", {}, null)).status).toBe(401);
    expect((await fetch(`${api.url}/empire/tier`)).status).toBe(404);
    expect(await snapshot()).toMatchObject({ events: 0, audits: 0 });
  });
});

describe("F1: lesing tildeler nivået fra ekte inventar", () => {
  it("virksomhet A (én ikke-eier-medlem) får T2 = gulvet, epoke 1, revidert med eier og sesjon; svaret er no-store", async () => {
    const r = await post(api, "/empire/tier", {}, S.a);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(r.cacheControl).toBe("no-store");
    expect(r.body).toMatchObject({ ok: true, outcome: "assigned" });
    const data = r.body["data"] as ViewData;
    expect(data).toMatchObject({ resolved: true, lifecycle: "active", effective_tier: "T2", floor: "T2", stored: { tier: "T2", tier_epoch: 1, assigned_by_kind: "system", approval_ref: null } });
    expect(data.floor_reasons).toEqual(["data_class:employee_data"]);
    expect(data.inventory_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await events(BA)).toEqual([{ kind: "assigned", from_tier: null, to_tier: "T2", tier_epoch: 1, source: "api", approval_ref: null }]);
    const audit = (await admin.query("SELECT type, decision, person_id, session_id, device_id FROM audit_events WHERE tenant_id = $1 AND tool_id = 'empire_tier'", [BA])).rows;
    expect(audit).toEqual([{ type: "empire.tier_assigned", decision: "ALLOW", person_id: OWNER, session_id: expect.any(String), device_id: S.a.device_id }]);
  });

  it("andre lesing er «unchanged» og skriver ingenting", async () => {
    const before = await snapshot();
    expect((await viewOf(api)).outcome).toBe("unchanged");
    expect(await snapshot()).toEqual(before);
  });
});

describe("F2: eierens klasse D-endring", () => {
  it("signert godkjenning hever T2 -> T3: epoke 2, hendelse, revisjon og forbrukt godkjenning; den vises ved neste lesing", async () => {
    const view = (await viewOf(api)).data;
    const change: Change = { from_tier: "T2", to_tier: "T3", inventory_digest: view.inventory_digest, tier_epoch: view.stored.tier_epoch };
    const approval = approve(change);
    const r = await changeTier(api, change, approval);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect(r.cacheControl).toBe("no-store");
    expect(r.body["data"]).toMatchObject({ effective_tier: "T3", floor: "T2", stored: { tier: "T3", tier_epoch: 2, assigned_by_kind: "person", approval_ref: approval.nonce } });
    expect((await events(BA)).at(-1)).toEqual({ kind: "owner_change", from_tier: "T2", to_tier: "T3", tier_epoch: 2, source: "api", approval_ref: approval.nonce });
    expect((await empireAudits(BA)).at(-1)).toMatchObject({ type: "empire.tier_changed", decision: "ALLOW", person_id: OWNER });
    const changed = (await admin.query("SELECT capability_class, action, payload FROM audit_events WHERE tenant_id = $1 AND type = 'empire.tier_changed' ORDER BY audit_id DESC LIMIT 1", [BA])).rows[0];
    expect(changed).toMatchObject({ capability_class: "D", action: "set_tier", payload: { approval_ref: approval.nonce, from_tier: "T2", to_tier: "T3", source: "api" } });
    const row = (await admin.query("SELECT tenant_id, tool_id, action, approver_person_id, approving_device_id FROM approvals WHERE nonce = $1", [approval.nonce])).rows;
    expect(row).toEqual([{ tenant_id: BA, tool_id: "empire_tier", action: "set_tier", approver_person_id: OWNER, approving_device_id: S.a.device_id }]);
    expect((await viewOf(api)).data).toMatchObject({ effective_tier: "T3", stored: { tier: "T3", tier_epoch: 2 } });
  });
});

describe("F3: alt annet enn en gyldig godkjenning nektes, og ingenting skrives", () => {
  const change = async (): Promise<Change> => {
    const view = (await viewOf(api)).data;
    return { from_tier: "T3", to_tier: "T4", inventory_digest: view.inventory_digest, tier_epoch: view.stored.tier_epoch };
  };
  const denied = async (r: Resp, approval: SignedApproval | undefined, reason: string): Promise<void> => {
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(403);
    expect(r.body).toMatchObject({ error: "policy_denied", reason });
    if (approval !== undefined) expect(await nonceUsed(approval)).toBe(false);
    expect(await tierRow(BA)).toMatchObject({ tier: "T3", tier_epoch: 2 });
  };

  it("uten godkjenning", async () => {
    const c = await change();
    await denied(await changeTier(api, c), undefined, "class_d_missing_approval");
    expect((await empireAudits(BA)).at(-1)).toMatchObject({ type: "empire.tier_change_denied", decision: "DENY", reason: "class_d_missing_approval" });
  });

  it("signert av et medlem som ikke er eier (egen enhet)", async () => {
    const c = await change();
    const approval = approve(c, { device: S.member.device_id, person: MEMBER });
    await denied(await changeTier(api, c, approval), approval, "class_d_approver_not_owner");
  });

  it("signert for en annen virksomhet (tenant) med eierens enhet der", async () => {
    const c = await change();
    const approval = approve(c, { tenant: BB });
    await denied(await changeTier(api, c, approval), approval, "class_d_unknown_device");
  });

  it("andre parametre enn forespørselen (signert for et annet målnivå)", async () => {
    const c = await change();
    const approval = approve(c, { signedFor: { to_tier: "T1" } });
    await denied(await changeTier(api, c, approval), approval, "class_d_parameters_mismatch");
  });

  it("signert for en annen epoke enn forespørselen (samme nivå og inventar)", async () => {
    const c = await change();
    const approval = approve(c, { signedFor: { tier_epoch: c.tier_epoch + 1 } });
    await denied(await changeTier(api, c, approval), approval, "class_d_parameters_mismatch");
  });

  it("en for lang engangs-ID avvises før noe leses eller forbrukes", async () => {
    const c = await change();
    const before = await snapshot();
    const approval = approve(c, { nonce: `n-${"x".repeat(199)}` });
    expect(approval.nonce).toHaveLength(201);
    await denied(await changeTier(api, c, approval), approval, "approval_nonce_too_long");
    expect((await snapshot()).events).toBe(before.events);
    expect((await empireAudits(BA)).at(-1)).toMatchObject({ type: "empire.tier_change_denied", decision: "DENY", reason: "approval_nonce_too_long" });
  });

  it("utløpt godkjenning", async () => {
    const c = await change();
    const approval = approve(c, { issuedAt: new Date(Date.now() - 120_000).toISOString(), ttlMs: 30_000 });
    await denied(await changeTier(api, c, approval), approval, "class_d_expired");
  });

  it("forfalsket signatur (annen nøkkel, eierens enhets-id)", async () => {
    const c = await change();
    const approval = approve(c, { key: generateDeviceKey() });
    await denied(await changeTier(api, c, approval), approval, "class_d_invalid_signature");
  });

  it("ugyldige felt gir 400 uten at tjenesten rører noe", async () => {
    const before = await snapshot();
    const c = await change();
    const without = (name: string): Record<string, unknown> => Object.fromEntries(Object.entries(c).filter(([key]) => key !== name));
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      ...["T9", " T3", 3, ["T3"]].map((value) => [{ ...c, from_tier: value }, "from_tier"] as const),
      ...["t4", "T4 ", 4, ["T4"]].map((value) => [{ ...c, to_tier: value }, "to_tier"] as const),
      [without("from_tier"), "from_tier"], [without("to_tier"), "to_tier"], [{ ...c, from_tier: "T9", to_tier: "T9" }, "from_tier"],
      [{ ...c, inventory_digest: "abc" }, "inventory_digest"], [without("tier_epoch"), "tier_epoch"], [{ ...c, tier_epoch: 0 }, "tier_epoch"], [{ ...c, tier_epoch: 1.5 }, "tier_epoch"], [{ ...c, tier_epoch: "2" }, "tier_epoch"],
      [{ ...c, approval: [] }, "approval_malformed"], [{ ...c, approval: "x" }, "approval_malformed"]
    ];
    for (const [body, reason] of cases) {
      const r = await post(api, "/empire/tier/change", body, S.a);
      expect(r.status, JSON.stringify(body).slice(0, 120)).toBe(400);
      expect(r.body, JSON.stringify(body).slice(0, 120)).toMatchObject({ error: "malformed_request", reason });
    }
    expect((await post(api, "/empire/tier/change", { ...c, tenant_id: BB }, S.a)).body).toMatchObject({ error: "identity_field_forbidden" });
    expect((await post(api, "/empire/tier", { extra: 1 }, S.a)).status).toBe(400);
    expect((await snapshot()).rows).toEqual(before.rows);
    expect((await snapshot()).events).toBe(before.events);
  });
});

describe("F4: gjenbruk av en godkjenning avvises selv når endringen ellers ville vært lovlig", () => {
  it("T3 -> T4 (godkjenning N), T4 -> T3, og N på nytt: nektet; bare den første gangen gjelder", async () => {
    const seen = (await viewOf(api)).data;
    const digest = seen.inventory_digest;
    const up: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: digest, tier_epoch: seen.stored.tier_epoch };
    const first = approve(up);
    expect((await changeTier(api, up, first)).status).toBe(200);
    const down: Change = { from_tier: "T4", to_tier: "T3", inventory_digest: digest, tier_epoch: seen.stored.tier_epoch + 1 };
    expect((await changeTier(api, down, approve(down))).status).toBe(200);
    const epoch = (await tierRow(BA))!.tier_epoch;
    // (a) Nøyaktig den gamle forespørselen: tilstanden har en ny epoke, så den er foreldet.
    const stale = await changeTier(api, up, first);
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect(stale.body).toMatchObject({ error: "change_rejected", reason: "stale_tier" });
    // (b) Den gamle godkjenningen mot den nye epoken: parametrene stemmer ikke.
    const rebound = await changeTier(api, { ...up, tier_epoch: epoch }, first);
    expect(rebound.status, JSON.stringify(rebound.body)).toBe(403);
    expect(rebound.body).toMatchObject({ error: "policy_denied", reason: "class_d_parameters_mismatch" });
    // (c) Samme engangs-ID i en ny, riktig signert godkjenning: brukt opp.
    const reused = await changeTier(api, { ...up, tier_epoch: epoch }, approve({ ...up, tier_epoch: epoch }, { nonce: first.nonce }));
    expect(reused.status, JSON.stringify(reused.body)).toBe(403);
    expect(reused.body).toMatchObject({ error: "policy_denied", reason: "class_d_nonce_already_used" });
    expect(await tierRow(BA)).toMatchObject({ tier: "T3", tier_epoch: epoch });
    expect(await scalar("SELECT count(*) AS n FROM approvals WHERE nonce = $1", [first.nonce])).toBe(1);
  });
});

describe("F5: gulvet kan aldri brytes, heller ikke med godkjenning", () => {
  it("T3 -> T1 nektes (below_floor) uten å forbruke godkjenningen; T3 -> T2 (= gulvet) er lovlig", async () => {
    const seen = (await viewOf(api)).data;
    const digest = seen.inventory_digest;
    const below: Change = { from_tier: "T3", to_tier: "T1", inventory_digest: digest, tier_epoch: seen.stored.tier_epoch };
    const approval = approve(below);
    const r = await changeTier(api, below, approval);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: "change_rejected", reason: "below_floor" });
    expect(await nonceUsed(approval)).toBe(false);
    expect(await tierRow(BA)).toMatchObject({ tier: "T3" });
    expect((await empireAudits(BA)).at(-1)).toMatchObject({ type: "empire.tier_change_denied", reason: "below_floor" });
    const floor: Change = { from_tier: "T3", to_tier: "T2", inventory_digest: digest, tier_epoch: seen.stored.tier_epoch };
    const lowered = await changeTier(api, floor, approve(floor));
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    expect(await tierRow(BA)).toMatchObject({ tier: "T2", assigned_by_kind: "person" });
  });
});

describe("F5b: lengdegrensen på engangs-ID-en", () => {
  it("nøyaktig 200 tegn godtas og lagres som godkjennings-ID (201 avvises i F3); tilbake til gulvet etterpå", async () => {
    const seen = (await viewOf(api)).data;
    const up: Change = { from_tier: "T2", to_tier: "T3", inventory_digest: seen.inventory_digest, tier_epoch: seen.stored.tier_epoch };
    const nonce = `n-${randomBytes(99).toString("hex")}`;
    expect(nonce).toHaveLength(200);
    const r = await changeTier(api, up, approve(up, { nonce }));
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect((await events(BA)).at(-1)).toMatchObject({ kind: "owner_change", to_tier: "T3", approval_ref: nonce });
    const down: Change = { from_tier: "T3", to_tier: "T2", inventory_digest: seen.inventory_digest, tier_epoch: seen.stored.tier_epoch + 1 };
    expect((await changeTier(api, down, approve(down))).status).toBe(200);
    expect(await tierRow(BA)).toMatchObject({ tier: "T2", assigned_by_kind: "person" });
  });
});

describe("F6: en ny tilkobling hever nivået, og en endring signert mot det gamle inventaret avvises", () => {
  it("connections-CLI-en (ekte prosess) registrerer github for A: nivået heves T2 -> T3 (forced_raise, epoke +1, kilde connection)", async () => {
    const seen = (await viewOf(api)).data;
    const epoch = seen.stored.tier_epoch;
    const dry = await run("connections-main.ts", ["register", "--tenant", BA, "--environment", "dev", "--mode", "organization_owned", "--connector", "github", "--label", "github_a", "--data-class", "BUSINESS_CONFIDENTIAL"], FLAGS_ON);
    expect(dry.code, dry.out).toBe(0);
    expect(await tierRow(BA), "dry-run endrer ikke nivået").toMatchObject({ tier: "T2", tier_epoch: epoch });
    const done = await run("connections-main.ts", ["register", "--tenant", BA, "--environment", "dev", "--mode", "organization_owned", "--connector", "github", "--label", "github_a", "--data-class", "BUSINESS_CONFIDENTIAL", "--confirm", BA], FLAGS_ON);
    expect(done.code, done.out).toBe(0);
    expect(done.out).toContain("sikkerhetsnivå: raised");
    expect(await tierRow(BA)).toMatchObject({ tier: "T3", tier_epoch: epoch + 1, assigned_by_kind: "system" });
    expect((await events(BA)).at(-1)).toMatchObject({ kind: "forced_raise", from_tier: "T2", to_tier: "T3", source: "connection" });
    expect((await empireAudits(BA)).at(-1)).toMatchObject({ type: "empire.tier_raised", person_id: "system" });
  });

  it("en godkjenning signert mot det gamle nivået/inventaret avvises (409) uten å forbrukes; med nytt avtrykk virker den", async () => {
    const view = (await viewOf(api)).data;
    expect(view.floor).toBe("T3");
    const events_before = (await events(BA)).length;
    const digestNow = view.inventory_digest;
    const stale = (await admin.query("SELECT inventory_digest FROM entity_security_tier_events WHERE tenant_id = $1 AND kind = 'assigned'", [BA])).rows[0].inventory_digest as string;
    expect(stale).not.toBe(digestNow);

    const epochNow = view.stored.tier_epoch;
    const oldTier: Change = { from_tier: "T2", to_tier: "T3", inventory_digest: stale, tier_epoch: epochNow };
    const a1 = approve(oldTier);
    const r1 = await changeTier(api, oldTier, a1);
    expect(r1.status).toBe(409);
    expect(r1.body).toMatchObject({ error: "change_rejected", reason: "stale_tier" });

    const oldDigest: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: stale, tier_epoch: epochNow };
    const a2 = approve(oldDigest);
    const r2 = await changeTier(api, oldDigest, a2);
    expect(r2.status).toBe(409);
    expect(r2.body).toMatchObject({ error: "change_rejected", reason: "stale_inventory" });
    const oldEpoch: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: digestNow, tier_epoch: epochNow - 1 };
    const a3 = approve(oldEpoch);
    const r3 = await changeTier(api, oldEpoch, a3);
    expect(r3.status).toBe(409);
    expect(r3.body).toMatchObject({ error: "change_rejected", reason: "stale_tier" });
    expect([await nonceUsed(a1), await nonceUsed(a2), await nonceUsed(a3)]).toEqual([false, false, false]);
    expect((await events(BA)).length).toBe(events_before);

    const fresh: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: digestNow, tier_epoch: epochNow };
    expect((await changeTier(api, fresh, approve(fresh))).status).toBe(200);
    const back: Change = { from_tier: "T4", to_tier: "T3", inventory_digest: digestNow, tier_epoch: epochNow + 1 };
    expect((await changeTier(api, back, approve(back))).status).toBe(200);
  });

  it("det nye gulvet gjelder: T3 -> T2 nektes selv med godkjenning", async () => {
    const seen = (await viewOf(api)).data;
    const below: Change = { from_tier: "T3", to_tier: "T2", inventory_digest: seen.inventory_digest, tier_epoch: seen.stored.tier_epoch };
    const approval = approve(below);
    const r = await changeTier(api, below, approval);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ reason: "below_floor" });
    expect(await nonceUsed(approval)).toBe(false);
  });
});

describe("F7: virksomhetene er isolert, og bare den suverene eieren (signert eier-kanal) slipper til", () => {
  it("virksomhet B får sitt eget T1, og A sine rader og tilkoblinger teller ikke for B", async () => {
    const b = await viewOf(api, S.b);
    expect(b.data).toMatchObject({ floor: "T1", effective_tier: "T1", floor_reasons: [] });
    expect((await events(BB)).map((e) => e.kind)).toEqual(["assigned"]);
    expect(await tierRow(BA)).toMatchObject({ tier: "T3" });
  });

  it("en B-godkjenning og en B-sesjon kan bare endre B", async () => {
    const seenB = (await viewOf(api, S.b)).data;
    const before = await tierRow(BA);
    const change: Change = { from_tier: "T1", to_tier: "T2", inventory_digest: seenB.inventory_digest, tier_epoch: seenB.stored.tier_epoch };
    const r = await changeTier(api, change, approve(change, { tenant: BB }), S.b);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await tierRow(BB)).toMatchObject({ tier: "T2", assigned_by_kind: "person" });
    expect(await tierRow(BA)).toEqual(before);
    // A-sesjonen med en B-godkjenning: avvist, ingenting endres noen av stedene.
    const seenA = (await viewOf(api)).data;
    const changeA: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: seenA.inventory_digest, tier_epoch: seenA.stored.tier_epoch };
    const cross = await changeTier(api, changeA, approve(changeA, { tenant: BB }), S.a);
    expect(cross.status).toBe(403);
    expect(cross.body).toMatchObject({ error: "policy_denied", reason: "class_d_unknown_device" });
    expect(await tierRow(BA)).toEqual(before);
  });

  it("et ikke-eier-medlem nektes (403 owner_required) både for lesing og endring; kun avslagene revideres, ingenting annet skrives", async () => {
    const before = await snapshot();
    const read = await post(api, "/empire/tier", {}, S.member);
    expect(read.status).toBe(403);
    expect(read.body).toMatchObject({ error: "owner_required" });
    const change = await changeTier(api, { from_tier: "T3", to_tier: "T4", inventory_digest: "a".repeat(64), tier_epoch: 1 }, undefined, S.member);
    expect(change.status).toBe(403);
    expect(change.body).toMatchObject({ error: "owner_required" });
    expect(await snapshot()).toEqual({ ...before, audits: before.audits + 2 });
    expect((await empireAudits(BA)).slice(-2)).toEqual([
      { type: "tool.denied", decision: "DENY", reason: "owner_required", person_id: MEMBER },
      { type: "tool.denied", decision: "DENY", reason: "owner_required", person_id: MEMBER }
    ]);
  });

  it("en ekstern virksomhet (ikke i eierens tenanter) kan ikke lese eller tildele sitt nivå", async () => {
    const r = await post(api, "/empire/tier", {}, S.external);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: "owner_required" });
    expect(await tierRow(XT)).toBeUndefined();
    expect(await events(XT)).toEqual([]);
  });

  it("talekanal (ikke en eier-kanal) kan ikke endre nivået", async () => {
    const seen = (await viewOf(api)).data;
    const change: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: seen.inventory_digest, tier_epoch: seen.stored.tier_epoch };
    const approval = approve(change);
    const r = await changeTier(api, change, approval, S.a, "voice");
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: "step_up_required", reason: "step_up_required:channel_voice_not_allowed" });
    expect(await nonceUsed(approval)).toBe(false);
    expect(await tierRow(BA)).toMatchObject({ tier: "T3" });
  });
});

describe("F7b: et gulv som har steget uten avstemming heves FØR en godkjenning brukes", () => {
  it("en kobling registrert med flagget av avstemmes ikke; en endring signert mot det gamle nivået hever først, avvises som foreldet og brenner ingenting", async () => {
    const seen = (await viewOf(api, S.b)).data;
    expect(seen.stored.tier).toBe("T2");
    const done = await run("connections-main.ts", ["register", "--tenant", BB, "--environment", "dev", "--mode", "organization_owned", "--connector", "github", "--label", "github_b", "--data-class", "BUSINESS_CONFIDENTIAL", "--confirm", BB], BASE_FLAGS);
    expect(done.code, done.out).toBe(0);
    expect(await tierRow(BB)).toMatchObject({ tier: "T2" });
    // En DRY-RUN (uten --confirm) med flagget på skriver heller ikke noe nivå: kun en utført tilkoblingsendring avstemmer.
    const dry = await run("connections-main.ts", ["register", "--tenant", BB, "--environment", "dev", "--mode", "organization_owned", "--connector", "slack", "--label", "slack_b", "--data-class", "PRIVATE"], FLAGS_ON);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).not.toContain("sikkerhetsnivå");
    expect(await tierRow(BB)).toMatchObject({ tier: "T2" });
    const change: Change = { from_tier: "T2", to_tier: "T4", inventory_digest: seen.inventory_digest, tier_epoch: seen.stored.tier_epoch };
    const approval = approve(change, { tenant: BB });
    const r = await changeTier(api, change, approval, S.b);
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({ error: "change_rejected", reason: "stale_tier" });
    expect(await nonceUsed(approval)).toBe(false);
    expect(await tierRow(BB)).toMatchObject({ tier: "T3", assigned_by_kind: "system" });
    expect((await events(BB)).at(-1)).toMatchObject({ kind: "forced_raise", from_tier: "T2", to_tier: "T3", source: "api" });
  });

  it("dobbel innsending av SAMME godkjenning gir nøyaktig én endring", async () => {
    const view = (await viewOf(api, S.b)).data;
    const change: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: view.inventory_digest, tier_epoch: view.stored.tier_epoch };
    const approval = approve(change, { tenant: BB });
    const epoch = (await tierRow(BB))!.tier_epoch;
    const results = await Promise.all([changeTier(api, change, approval, S.b), changeTier(api, change, approval, S.b)]);
    expect(results.map((r) => r.status).filter((c) => c === 200), JSON.stringify(results.map((r) => r.body))).toHaveLength(1);
    expect(await tierRow(BB)).toMatchObject({ tier: "T4", tier_epoch: epoch + 1 });
    expect((await events(BB)).filter((e) => e.approval_ref === approval.nonce)).toHaveLength(1);
    expect(await scalar("SELECT count(*) AS n FROM approvals WHERE nonce = $1", [approval.nonce])).toBe(1);
  });
});

describe("F8: Sikkerhet-senteret viser nivået", () => {
  it("virksomhet A: seksjonen empire_tier med nivå, gulv, epoke og lukkede årsakskoder; ingen knapp", async () => {
    const sections = await securityCenter(api, S.a);
    const section = sections.find((s) => s.id === "empire_tier");
    expect(section).toBeDefined();
    const row = (await tierRow(BA))!;
    const state = section!.items.find((i) => i.id === "empire_tier_state");
    expect(state).toMatchObject({ status: "OK", facts: { resolved: true, effective_tier: "T3", stored_tier: "T3", floor: "T3", tier_epoch: row.tier_epoch, raise_pending: false } });
    const floor = section!.items.find((i) => i.id === "empire_tier_floor");
    expect(floor?.detail_no).toContain("authority:D");
    const report = await post(api, "/control/center", { center: "security" }, S.a);
    expect(JSON.stringify(report.body["data"]["report"]["actions"] ?? [])).not.toContain("/empire/");
  });

  it("eierens personlige tenant har ingen slik seksjon", async () => {
    const sections = await securityCenter(api, S.home);
    expect(sections.find((s) => s.id === "empire_tier")).toBeUndefined();
    expect(sections.length).toBeGreaterThan(2);
  });
});

describe("F9: kill switch", () => {
  it("med bremsen på nektes endringen uten at godkjenningen forbrukes; lesingen virker og bærer kill_switch; av = virker igjen", async () => {
    const seen = (await viewOf(api)).data;
    const change: Change = { from_tier: "T3", to_tier: "T4", inventory_digest: seen.inventory_digest, tier_epoch: seen.stored.tier_epoch };
    const approval = approve(change, { ttlMs: 240_000 });
    const on = await post(api, "/executive/mutate", { action: "activate_kill_switch", parameters: { reason: "wpmce1 flyttest" } }, S.home);
    expect(on.status, JSON.stringify(on.body).slice(0, 300)).toBe(200);
    try {
      const denied = await changeTier(api, change, approval);
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);
      expect(denied.body).toMatchObject({ error: "policy_denied", reason: "kill_switch_active" });
      expect(await nonceUsed(approval)).toBe(false);
      expect(await tierRow(BA)).toMatchObject({ tier: "T3" });
      const read = await post(api, "/empire/tier", {}, S.a);
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ kill_switch: "active" });
    } finally {
      const off = await post(api, "/executive/mutate", { action: "deactivate_kill_switch", parameters: {} }, S.home);
      expect(off.status, JSON.stringify(off.body).slice(0, 300)).toBe(200);
    }
    const ok = await changeTier(api, change, approval);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await tierRow(BA)).toMatchObject({ tier: "T4" });
  });
});

describe("F10: en suspendert virksomhet kan ikke endres", () => {
  it("organisasjonen settes suspendert: endringen nektes og ingenting skrives", async () => {
    const view = (await viewOf(api, S.b)).data;
    const change: Change = { from_tier: view.stored.tier, to_tier: view.stored.tier === "T4" ? "T3" : "T4", inventory_digest: view.inventory_digest, tier_epoch: view.stored.tier_epoch };
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE organizations SET lifecycle_state = 'suspended' WHERE tenant_id = $1", [BB]);
      await client.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, 'active', 'suspended', 'system', 'flyttest')", [`ev-${BB}`, BB]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const before = await tierRow(BB);
    const approval = approve(change, { tenant: BB });
    const r = await changeTier(api, change, approval, S.b);
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({ error: "change_rejected", reason: "not_active" });
    expect(await nonceUsed(approval)).toBe(false);
    expect(await tierRow(BB)).toEqual(before);
  });
});

describe("F11: eier-CLI-en (ekte prosess)", () => {
  it("status leser uten å skrive; reconcile er dry-run uten --confirm; feil --confirm nektes", async () => {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-mce-cli', 'tenant-mce-cli', 'business')");
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-mce-cli', 'tenant-mce-cli', 'tenant-mce-cli')");
    const before = await snapshot();
    const status = await run("empire-tier-main.ts", ["status"], FLAGS_ON);
    expect(status.code, status.out).toBe(0);
    expect(status.out).toContain(BA);
    expect(status.out).toContain("tenant-mce-cli: ikke tildelt; gulv T1");
    const dry = await run("empire-tier-main.ts", ["reconcile", "--tenant", "tenant-mce-cli"], FLAGS_ON);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain("DRY-RUN: ville tildele T1");
    const wrong = await run("empire-tier-main.ts", ["reconcile", "--tenant", "tenant-mce-cli", "--confirm", "all"], FLAGS_ON);
    expect(wrong.code).toBe(2);
    expect(await snapshot()).toEqual(before);
  });

  it("--confirm tildeler (kilde cli); --all --confirm all avstemmer alle", async () => {
    const done = await run("empire-tier-main.ts", ["reconcile", "--tenant", "tenant-mce-cli", "--confirm", "tenant-mce-cli"], FLAGS_ON);
    expect(done.code, done.out).toBe(0);
    expect(done.out).toContain("assigned: tenant-mce-cli");
    expect(await events("tenant-mce-cli")).toMatchObject([{ kind: "assigned", source: "cli" }]);
    const all = await run("empire-tier-main.ts", ["reconcile", "--all", "--confirm", "all"], FLAGS_ON);
    expect(all.code, all.out).toBe(0);
    expect(await tierRow(XT), "den eksterne virksomheten avstemmes av eierens CLI (kun nivå, ingen tilgang)").toMatchObject({ tier: "T1" });
  });

  it("AV: kommandoen nekter uten å lese eller skrive; ugyldig verdi nekter", async () => {
    const before = await snapshot();
    const off = await run("empire-tier-main.ts", ["reconcile", "--all", "--confirm", "all"], BASE_FLAGS);
    expect(off.code).toBe(2);
    expect(off.out).toContain("JARVIS_EMPIRE");
    const invalid = await run("empire-tier-main.ts", ["status"], { ...BASE_FLAGS, JARVIS_EMPIRE: "On" });
    expect(invalid.code).toBe(2);
    expect(await snapshot()).toEqual(before);
  });

  it("ugyldig flaggverdi stopper tilkoblings-CLI-en før noe skrives", async () => {
    const before = await snapshot();
    const bad = await run("connections-main.ts", ["register", "--tenant", BA, "--environment", "dev", "--mode", "organization_owned", "--connector", "slack", "--label", "slack_bad", "--data-class", "PRIVATE", "--confirm", BA], { ...BASE_FLAGS, JARVIS_EMPIRE: "On" });
    expect(bad.code, bad.out).toBe(2);
    expect(await scalar("SELECT count(*) AS n FROM service_connections WHERE account_label = 'slack_bad'")).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it("kroken etter en tilkoblingskommando avstemmer bare en utført (exit 0, --confirm) kommando med flagget på", async () => {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-mce-hook', 'tenant-mce-hook', 'business')");
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ('org-mce-hook', 'tenant-mce-hook', 'tenant-mce-hook')");
    const lines: string[] = [];
    const hook = (argv: string[], exitCode: number, env: Record<string, string>) =>
      reconcileAfterConnectionCommand({ argv, exitCode, env, pool: admin, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) }, catalog: () => empireConnectorCatalog() });
    const argv = ["register", "--tenant", "tenant-mce-hook", "--confirm", "tenant-mce-hook"];
    await hook(argv, 1, { JARVIS_EMPIRE: "on" });
    await hook(argv.slice(0, 3), 0, { JARVIS_EMPIRE: "on" });
    await hook(argv, 0, {});
    expect(await tierRow("tenant-mce-hook")).toBeUndefined();
    expect(lines).toEqual([]);
    await hook(argv, 0, { JARVIS_EMPIRE: "on" });
    expect(await tierRow("tenant-mce-hook")).toMatchObject({ tier: "T1" });
    expect(lines.join("\n")).toContain("sikkerhetsnivå: assigned");
  });

  it("connections-CLI med flagget AV rører ikke nivåene", async () => {
    const before = await snapshot();
    const done = await run("connections-main.ts", ["register", "--tenant", BA, "--environment", "dev", "--mode", "organization_owned", "--connector", "slack", "--label", "slack_a", "--data-class", "PRIVATE", "--confirm", BA], BASE_FLAGS);
    expect(done.code, done.out).toBe(0);
    expect(done.out).not.toContain("sikkerhetsnivå");
    expect(await snapshot()).toEqual(before);
  });
});

describe("F12: FLAGG AV og oppstartsavslag", () => {
  it("uten JARVIS_EMPIRE finnes ikke rutene, ingen senterseksjon, ingenting skrives og de andre seksjonene er uendret", async () => {
    const onSections = (await securityCenter(api, S.a)).filter((s) => s.id !== "empire_tier").map((s) => ({ id: s.id, items: s.items.map((i) => i.id) }));
    const off = await startApi("api-off", BASE_FLAGS);
    expect(off.log).not.toContain("empire_tier_enabled");
    const before = await snapshot();
    const digest = "a".repeat(64);
    const unknown = await post(off, "/empire/finnes-ikke", {}, S.a);
    for (const [path, body] of [["/empire/tier", {}], ["/empire/tier/change", { from_tier: "T1", to_tier: "T2", inventory_digest: digest, tier_epoch: 1 }]] as const) {
      const r = await post(off, path, body, S.a);
      expect(r.status, path).toBe(404);
      expect(Object.keys(r.body).sort(), path).toEqual(Object.keys(unknown.body).sort());
      expect(r.body["error"], path).toBe(unknown.body["error"]);
    }
    const offSections = await securityCenter(off, S.a);
    expect(offSections.find((s) => s.id === "empire_tier")).toBeUndefined();
    expect(offSections.map((s) => ({ id: s.id, items: s.items.map((i) => i.id) }))).toEqual(onSections);
    expect(await snapshot()).toEqual(before);
    await off.stop();
  });

  it("ugyldig verdi (JARVIS_EMPIRE=true) nekter oppstart uten å gjengi verdien", async () => {
    const r = await run("main.ts", [], { ...BASE_FLAGS, JARVIS_EMPIRE: "true", JARVIS_API_PORT: String(await freePort()) });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("JARVIS_EMPIRE");
    expect(r.out).not.toContain("jarvis-api listening");
  });

  it("på uten medlemskap v2 nekter oppstart", async () => {
    const r = await run("main.ts", [], { ...FLAGS_ON, JARVIS_MC_MEMBERSHIP_V2: "false", JARVIS_API_PORT: String(await freePort()) });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("empire_requires_membership_v2_refusing_to_start");
  });

  it("ingen hemmelighet eller grant i prosesslogger", () => {
    for (const p of procs) {
      for (const token of grants.values()) expect(p.log.includes(token), p.name).toBe(false);
      expect(p.log, p.name).not.toContain("PRIVATE KEY");
    }
  });
});
