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
import { CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS } from "../src/control-center/shared.ts";
import { MEMORY_EXPORT_MARKDOWN_FLAG } from "../src/memory-data.ts";
import { ALLOWED_OUTSIDE, splitFences } from "../../../modules/memory/test/support/markdown-outside.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";
import { memoryWorld, seedMemoryWorld } from "./support/wph3-memory-world.ts";

/**
 * WP-WIRE1a FLYTTEST: eksporten som Markdown gjennom den EKTE sammensetningen. `main.ts` startes to ganger som egne prosesser mot ekte Postgres (NOSUPERUSER-runtimerolle) med eksport-ruten PÅ: én gang med
 * `JARVIS_MEMORY_EXPORT_MARKDOWN=on` og én gang med en verdi som ikke er eksakt `on`. Grant, eier-port, step-up, eksportør, revisjon og RLS er ekte; kun de eksterne grensene mangler (ingen leverandør-nøkler).
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TENANT = "tenant-w1a-own";
const OWNER = "person-w1a-owner";
const MEMBER = "person-w1a-member";
const RT_USER = "jarvis_w1a_rt";
const RT_PASSWORD = "w1a-runtime-pw-123456";
const DB = "jarvis_w1a_export";
const WORLD = memoryWorld(TENANT, OWNER, MEMBER);
const HOSTILE = "![sporingsbilde](https://eksempel.invalid/p.png) <img src=x onerror=alert(1)>\n```\n# Falsk overskrift\n![bilde](https://eksempel.invalid/b.png)\n`````";

const OWNER_SUBJECT = { device_id: "dev-w1a-owner", person_id: OWNER, tenant_id: TENANT, memory_space: "personal" } as const;
const MEMBER_SUBJECT = { device_id: "dev-w1a-member", person_id: MEMBER, tenant_id: TENANT, memory_space: "personal" } as const;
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

async function boot(flagValue: string): Promise<string> {
  const port = await freePort();
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-w1a-export-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(dbPort), JARVIS_DB_NAME: DB, JARVIS_DB_USER: RT_USER, JARVIS_DB_PASSWORD: RT_PASSWORD, JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT, JARVIS_OWNER_PERSON_ID: OWNER, JARVIS_OWNER_NAME: "Eier", JARVIS_API_PORT: String(port),
    [CONTROL_CENTER_FLAGS.memory]: "on", [CONTROL_FEATURE_FLAGS.memoryErasure]: "on", [MEMORY_EXPORT_MARKDOWN_FLAG]: flagValue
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
async function post(url: string, body: Record<string, unknown>, as: typeof OWNER_SUBJECT | typeof MEMBER_SUBJECT = OWNER_SUBJECT): Promise<{ status: number; body: any }> {
  const cacheKey = `${url}|${as.device_id}`;
  let grant = grants.get(cacheKey);
  if (grant === undefined) {
    grant = await mintGrant(url, { ...as, channel: "web" }, keys[as.device_id] as TestDeviceKey);
    grants.set(cacheKey, grant);
  }
  const res = await fetch(`${url}/owner/memory-data`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: grant, ...body }) });
  return { status: res.status, body: (await res.json()) as any };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const exportAudits = async (): Promise<number> => Number((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'memory_data.exported'", [TENANT])).rows[0].n);
const lastExportPayload = async (): Promise<Record<string, unknown>> => (await admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'memory_data.exported' ORDER BY audit_id DESC LIMIT 1", [TENANT])).rows[0].payload as Record<string, unknown>;
const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(body).filter(([key]) => key !== "request_id"));
interface File { name: string; content: string }

let on = "";
let off = "";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-w1a-export-"));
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
  await seedMemoryWorld(admin, WORLD);
  await admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity)
     VALUES ('mi-w1a-hostile', $1, 'personal', $2, 'semantic', 'Fiendtlig notat', $3, $4, now(), now(), 'trusted', 'normal')`,
    [TENANT, OWNER, HOSTILE, WORLD.ids.sources.conv]
  );
  // En kilde som KUN en helserad peker på: referansen hører til helsefilen, aldri til den generelle kildefilen.
  await admin.query(`INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-w1a-kun-helse', $1, 'document', 'dokumentref-kun-helse', 'internal')`, [TENANT]);
  await admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity)
     VALUES ('mi-w1a-kun-helse', $1, 'health', $2, 'semantic', 'Syntetisk helsenotat', 'Syntetisk innhold', 'src-w1a-kun-helse', now(), now(), 'trusted', 'special')`,
    [TENANT, OWNER]
  );
  for (const s of [OWNER_SUBJECT, MEMBER_SUBJECT]) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [s.device_id, s.tenant_id, s.person_id, keys[s.device_id]?.publicKeyPem]);
  }
  on = await boot("on");
  off = await boot("true");
}, 420_000);

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await admin?.end();
  await stopDb?.();
}, 120_000);

describe("flagget PÅ (eksakt `on`)", () => {
  it("eieren får eksporten som filer: samme redaksjon, helse i egne filer, all lagret tekst inert, og revisjon for lesingen", async () => {
    const before = await exportAudits();
    const res = await post(on, { action: "export", scope: "tenant", include_health: true, format: "markdown" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ format: "markdown", contract_version: 1 });
    expect(res.body.data.totals.redacted_values).toBeGreaterThanOrEqual(2);
    const files = res.body.data.files as File[];
    const names = files.map((f) => f.name);
    expect(names).toContain("oversikt.md");
    expect(names).toContain("memory_items.md");
    expect(names).toContain("memory_items.helse.md");
    for (const file of files) {
      const parts = splitFences(file.content);
      expect(parts.unterminated, file.name).toBe(false);
      for (const line of parts.outside) expect(line, `${file.name}: ${line}`).toMatch(ALLOWED_OUTSIDE);
    }
    const items = files.find((f) => f.name === "memory_items.md") as File;
    expect(splitFences(items.content).inside.join("\n")).toContain("<img src=x onerror=alert(1)>");
    const text = JSON.stringify(files);
    for (const leak of [WORLD.secrets.token, WORLD.secrets.nested]) expect(text).not.toContain(leak);
    for (const file of files.filter((f) => !f.name.includes(".helse."))) expect(file.content, file.name).not.toContain("Notat om hodepine");
    expect((files.find((f) => f.name === "memory_items.helse.md") as File).content).toContain("Notat om hodepine");
    for (const file of files.filter((f) => !f.name.includes(".helse."))) expect(file.content, file.name).not.toContain("dokumentref-kun-helse");
    expect((files.find((f) => f.name === "sources.helse.md") as File).content).toContain("dokumentref-kun-helse");
    expect((files.find((f) => f.name === "sources.md") as File).content).toContain(`${WORLD.ids.sources.conv}`);
    expect(await exportAudits()).toBe(before + 1);
    expect((await lastExportPayload())["format"]).toBe("markdown");
  });

  it("uten `include_health` er helse-innholdet borte fra alle filer", async () => {
    const res = await post(on, { action: "export", scope: "tenant", format: "markdown" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.data.files)).not.toContain("Notat om hodepine");
    expect(JSON.stringify(res.body.data.files)).not.toContain("dokumentref-kun-helse");
    expect((res.body.data.files as File[]).map((f) => f.name)).not.toContain("memory_items.helse.md");
    expect((res.body.data.files as File[]).map((f) => f.name)).not.toContain("sources.helse.md");
    expect((res.body.data.files as File[]).find((f) => f.name === "oversikt.md")?.content).toContain("not_requested_use_include_health");
  });

  it("ugyldig `format` og en ikke-eier får nei, uten lesing og uten revisjon av eksport", async () => {
    const before = await exportAudits();
    expect(await post(on, { action: "export", scope: "tenant", format: "xml" })).toMatchObject({ status: 400, body: { error: "malformed_request", reason: "format" } });
    expect(await post(on, { action: "export", scope: "tenant", format: "markdown" }, MEMBER_SUBJECT)).toMatchObject({ status: 403, body: { error: "owner_required" } });
    expect(await exportAudits()).toBe(before);
  });
});

describe("flagget AV (ikke eksakt `on`)", () => {
  it("`format` er et ukjent felt, nøyaktig som et hvilket som helst annet ukjent felt, og ingenting leses", async () => {
    const before = await exportAudits();
    const format = await post(off, { action: "export", scope: "tenant", format: "markdown" });
    const other = await post(off, { action: "export", scope: "tenant", formatx: "markdown" });
    expect(format.status).toBe(400);
    expect(format.status).toBe(other.status);
    expect(withoutRequestId(format.body)).toEqual(withoutRequestId(other.body));
    expect(format.body).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    expect(await exportAudits()).toBe(before);
  });

  it("eksporten uten `format` er den samme JSON-eksporten som med flagget PÅ (unntatt tidspunktet)", async () => {
    const request = { action: "export", scope: "tenant", include_health: true };
    const withFlag = await post(on, request);
    // Revisjonen bærer formen (en lukket verdi) kun når Markdown-valget finnes; uten flagget er raden som før.
    expect((await lastExportPayload())["format"]).toBe("json");
    const without = await post(off, request);
    expect(await lastExportPayload()).not.toHaveProperty("format");
    expect(withFlag.status).toBe(200);
    expect(without.status).toBe(200);
    const strip = (data: Record<string, unknown>): Record<string, unknown> => ({ ...data, generated_at: "" });
    expect(strip(without.body.data)).toEqual(strip(withFlag.body.data));
    expect(without.body.data).toMatchObject({ kind: "jarvis.memory_export" });
    expect(without.body.data).not.toHaveProperty("files");
  });
});
