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
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { POLICY_JOURNAL_FLAG } from "../src/control-center/policy-journal.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-WIRE1a FLYTTEST: journalvisningen gjennom den EKTE sammensetningen. `main.ts` startes tre ganger mot ekte Postgres (NOSUPERUSER-runtimerolle): flagg PÅ med sluk `db`, flagg satt til noe annet enn eksakt `on` med sluk `db`, og
 * flagg PÅ uten sluk. Grant, eier-port, Policy Gateway, kill switch, sluket, journaltabellen og RLS er ekte: avslaget i journalen oppstår ved at eieren leser senteret mens kill switch er på.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-w1a-journal";
const OWNER = "person-w1a-jowner";
const MEMBER = "person-w1a-jmember";
const RT_USER = "jarvis_w1a_jrt";
// Bygges ved kjøring (aldri en bokstavelig verdi i kilden): passordet til testrollen i den midlertidige databasen.
const RT_PASSWORD = randomBytes(18).toString("hex");
const DB = "jarvis_w1a_journal";

const OWNER_SUBJECT = { device_id: "dev-w1a-jowner", person_id: OWNER, tenant_id: TENANT, memory_space: "personal" } as const;
const MEMBER_SUBJECT = { device_id: "dev-w1a-jmember", person_id: MEMBER, tenant_id: TENANT, memory_space: "personal" } as const;
type Subject = typeof OWNER_SUBJECT | typeof MEMBER_SUBJECT;
const keys: Record<string, TestDeviceKey> = { [OWNER_SUBJECT.device_id]: generateDeviceKey(), [MEMBER_SUBJECT.device_id]: generateDeviceKey() };

let stopDb: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let dbPort = 0;
const children: ChildProcess[] = [];
const grants = new Map<string, string>();

const freePort = (): Promise<number> => new Promise((ok, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});

async function boot(extra: Record<string, string>): Promise<string> {
  const port = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-w1a-journal-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB, JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Eier", JARVIS_API_PORT: String(port), ...extra
  };
  let log = "";
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise<string>((ok, fail) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`api: timeout:\n${log.slice(-2500)}`)); }, 150_000);
    let ready = false;
    const onData = (buf: Buffer): void => {
      log = (log + buf.toString()).slice(-200_000);
      if (!ready && log.includes("jarvis-api listening")) { ready = true; clearTimeout(timer); ok(`http://127.0.0.1:${port}`); }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => { if (!ready) { clearTimeout(timer); fail(new Error(`api avsluttet (${code}):\n${log.slice(-2500)}`)); } });
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function post(url: string, path: string, body: Record<string, unknown>, as: Subject = OWNER_SUBJECT): Promise<{ status: number; body: any }> {
  const cacheKey = `${url}|${as.device_id}`;
  let grant = grants.get(cacheKey);
  if (grant === undefined) {
    grant = await mintGrant(url, { ...as, channel: "web" }, keys[as.device_id] as TestDeviceKey);
    grants.set(cacheKey, grant);
  }
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: grant, ...body }) });
  return { status: res.status, body: (await res.json()) as any };
}
const authority = async (url: string, as: Subject = OWNER_SUBJECT): Promise<{ status: number; body: any }> => post(url, "/control/center", { center: "authority" }, as);
const sectionsOf = (body: any): any[] => body.data.report.sections;
/* eslint-enable @typescript-eslint/no-explicit-any */

let on = "";
let other = "";
let noSink = "";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-w1a-journal-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stopDb = leased.stop;
  dbPort = leased.port;
  await leased.postgres.createDatabase(DB);
  admin = new pg.Pool({ host: "127.0.0.1", port: dbPort, database: DB, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [TENANT]);
  for (const [person, role] of [[OWNER, "owner"], [MEMBER, "member"]] as const) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3)", [person, TENANT, role]);
  }
  for (const space of ["personal", "business", "project", "home", "guest", "shared", "health"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-w1a-journal-${space}`, TENANT, space]);
  }
  for (const s of [OWNER_SUBJECT, MEMBER_SUBJECT]) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [s.device_id, s.tenant_id, s.person_id, keys[s.device_id]?.publicKeyPem]);
  }
  on = await boot({ JARVIS_POLICY_AUDIT_SINK: "db", [POLICY_JOURNAL_FLAG]: "on" });
  other = await boot({ JARVIS_POLICY_AUDIT_SINK: "db", [POLICY_JOURNAL_FLAG]: "true" });
  noSink = await boot({ [POLICY_JOURNAL_FLAG]: "on" });
}, 600_000);

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("flagget PÅ med sluk `db`", () => {
  it("et avslag (senteret lest mens kill switch er på) kommer til syne i journalen, uten person, sesjon eller enhet", async () => {
    expect((await authority(on)).status).toBe(200);
    expect((await post(on, "/executive/mutate", { action: "activate_kill_switch", parameters: { reason: "wp-wire1a flyttest" } })).status).toBe(200);
    try {
      const denied = await authority(on);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ error: "tool_denied" });
    } finally {
      expect((await post(on, "/executive/mutate", { action: "deactivate_kill_switch", parameters: {} })).status).toBe(200);
    }

    // Sluket skriver i bunter: les til avslaget har kommet fram.
    let section: Record<string, unknown> | undefined;
    const deadline = Date.now() + 30_000;
    do {
      const res = await authority(on);
      expect(res.status).toBe(200);
      section = sectionsOf(res.body).find((s) => s.id === "policy_journal");
      const items = (section?.["items"] ?? []) as Array<{ id: string; facts?: Record<string, unknown> }>;
      if (items.some((i) => i.id.startsWith("journal_deny_") && i.facts?.["reason"] === "kill_switch_active")) break;
      await new Promise((ok) => setTimeout(ok, 500));
    } while (Date.now() < deadline);

    const items = (section?.["items"] ?? []) as Array<{ id: string; facts?: Record<string, unknown> }>;
    const deny = items.find((i) => i.id.startsWith("journal_deny_") && i.facts?.["reason"] === "kill_switch_active");
    expect(deny?.facts).toMatchObject({ tool_id: "executive", action: "get_control_center", capability_class: "A", actor_kind: "person" });
    expect(Number(items.find((i) => i.id === "journal_totals")?.facts?.["allow_24h"])).toBeGreaterThan(0);
    expect(items.some((i) => i.id.startsWith("journal_group_") && i.facts?.["reason"] === "class_a_read")).toBe(true);
    const text = JSON.stringify(section);
    for (const identity of [OWNER, MEMBER, OWNER_SUBJECT.device_id, "session"]) expect(text, identity).not.toContain(identity);
  }, 90_000);

  it("en annen enn eieren får ikke senteret (samme port som før)", async () => {
    expect((await authority(on, MEMBER_SUBJECT)).status).toBe(403);
  });
});

describe("flagget AV eller sluk AV: ingen observerbar forskjell", () => {
  it("en annen flaggverdi og en prosess uten sluk har samme seksjoner som PÅ, minus journalen", async () => {
    const withJournal = await authority(on);
    const ids = sectionsOf(withJournal.body).map((s) => s.id);
    expect(ids.at(-1)).toBe("policy_journal");
    for (const url of [other, noSink]) {
      const res = await authority(url);
      expect(res.status).toBe(200);
      expect(sectionsOf(res.body).map((s) => s.id)).toEqual(ids.slice(0, -1));
    }
    const policyItems = async (url: string): Promise<string[]> => (sectionsOf((await authority(url)).body).find((s) => s.id === "policies").items as Array<{ id: string }>).map((i) => i.id);
    expect(await policyItems(other)).toContain("policy_audit");
    expect(await policyItems(noSink)).not.toContain("policy_audit");
  });
});
