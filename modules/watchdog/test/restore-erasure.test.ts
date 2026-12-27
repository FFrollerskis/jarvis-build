import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations, verifyAuditTenant, withTenantTransaction, writeAudit } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ErasureService, type ErasureScope } from "@jarvis/erasure";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { applyErasureLedger, BackupService, readErasureLedger, type ErasureLedgerSource } from "@jarvis/watchdog";
import { LocalHashEmbedding } from "../../memory/src/index.ts";

/**
 * Restore gjenanvender slettinger (docs/DATA_ERASURE.md §8), mot ekte Postgres og den ekte `ErasureService`: sikkerhetskopi FØR sletting, gjenoppretting til en fersk database, og slettet innhold er borte - mens innhold som
 * ikke var omfattet (og innhold opprettet etter en tidligere sletting) står. Feiler gjenanvendelsen, er gjenopprettingen ikke fullført og databasen tom. Syntetiske data; markøren «zzre» finnes bare i innholdet testen følger.
 */
const T = "tenant-re";
const U = "tenant-re-b";
const C = "tenant-re-c";
const P = "person-re-owner";
const Q = "person-re-other";

let stop: (() => Promise<void>) | undefined;
let port = 0;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;
const dirs: string[] = [];
const pools: pg.Pool[] = [];
let dirBefore: string;
let dirBackup: string;
let dirNewer: string;
let cluster: InstanceType<typeof EmbeddedPostgres>;

const adminPool = (database: string): pg.Pool => {
  const pool = new pg.Pool({ host: "127.0.0.1", port, database, user: "postgres", password: "pw" });
  pool.on("error", () => undefined);
  pools.push(pool);
  return pool;
};

/** En fersk, migrert database i samme klynge (restore-mål). */
async function freshDatabase(name: string): Promise<pg.Pool> {
  await cluster.createDatabase(name);
  const pool = adminPool(name);
  await runMigrations(pool);
  return pool;
}

async function backup(pool: pg.Pool): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "re-bk-"));
  dirs.push(dir);
  await new BackupService(pool).backup(dir);
  return dir;
}

const restore = (dir: string, target: pg.Pool, erasureLedger: ErasureLedgerSource) => new BackupService(admin).restore(dir, target, { erasureLedger });

const identity = (tenant: string): IdentityContext => ({
  person_id: P, tenant_id: tenant, memory_space_id: "personal", session_id: `ses-erase-${randomUUID()}`, device_id: "dev-re-p", channel: "api", auth_strength: "active"
});

async function erase(scope: ErasureScope): Promise<string> {
  const requestId = `req-re-${randomUUID()}`;
  // Slik produktets sletterute: intensjonen revideres før noe slettes. Journalkontrollen i gjenanvendelsen sammenligner revisjonsradene.
  await withTenantTransaction(admin, scope.tenant_id, (client) => writeAudit(client, identity(scope.tenant_id), { type: "memory_data.erase_requested", payload: { ledger_id: requestId } }));
  const result = await svc.executeErasure({ scope, requestId, identity: identity(scope.tenant_id) });
  expect(result.status, result.error).toBe("completed");
  return requestId;
}

const count = async (pool: pg.Pool, sql: string, params: unknown[] = []): Promise<number> => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;

/** Rader (hele raden, alle kolonner) som inneholder markøren, i tabellene som kan bære den. */
async function marked(pool: pg.Pool, marker: string): Promise<number> {
  let total = 0;
  for (const table of ["messages", "memory_items", "memory_versions", "tasks", "artifacts", "knowledge_documents"]) {
    total += await count(pool, `SELECT count(*)::int AS n FROM ${table} t WHERE to_jsonb(t.*)::text LIKE $1`, [`%${marker}%`]);
  }
  return total;
}

async function knowledgeDocument(id: string, external: string, content: string): Promise<void> {
  await admin.query(
    `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash)
     VALUES ($1, $2, 'personal', 'filesystem', 'fs:re', $3, 'file:///' || $3, 't', $4, 'text/markdown', $1)`,
    [id, T, external, content]
  );
  await admin.query("INSERT INTO knowledge_embeddings (knowledge_document_id, tenant_id, memory_space_id, model, dim, embedding) VALUES ($1, $2, 'personal', 'test-v1', 2, '{0.1,0.2}')", [id, T]);
}

async function item(id: string, tenant: string, space: string, person: string, source: string, content: string): Promise<void> {
  await admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, sensitivity, trust_level, confidence, version, status, has_conflict, retention_rule)
     VALUES ($1, $2, $3, $4, 'semantic', $1, $5, $6, now(), now(), 'normal', 'internal', 0.9, 1, 'active', false, 'keep')`,
    [id, tenant, space, person, content, source]
  );
}

const auditTrace = async (pool: pg.Pool, tenant: string) =>
  (await pool.query("SELECT person_id, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'security.restore_erasures_reapplied' ORDER BY audit_id", [tenant])).rows;

const tenantCount = (pool: pg.Pool): Promise<number> => count(pool, "SELECT count(*)::int AS n FROM tenants");

let ids: { space: string; person: string; document: string; conversation: string; resynced: string };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-restore-erasure-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  cluster = leased.postgres;
  await cluster.createDatabase("jarvis_source");
  admin = adminPool("jarvis_source");
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_re_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_re_rt");
  app = createPool({ host: "127.0.0.1", port, database: "jarvis_source", user: "jarvis_re_rt", password: "pw2" });
  app.on("error", () => undefined);
  pools.push(app);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: P, owner_tenants: [T, U, C] } });
  svc = new ErasureService(app, policy, new LocalHashEmbedding());

  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person'), ($2, 'B', 'person'), ($3, 'C', 'person')", [T, U, C]);
  for (const [tenant, space] of [[T, "personal"], [T, "home"], [T, "health"], [U, "personal"], [C, "personal"]]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  }
  for (const person of [P, Q]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  }
  for (const [person, tenant] of [[P, T], [Q, T], [P, U], [P, C]]) await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('dev-re-p', $1, $2, 'pc'), ('dev-re-q', $1, $3, 'pc'), ('dev-re-u', $4, $2, 'pc')", [T, P, Q, U]);
  for (const [session, tenant, person, device, status, text] of [
    ["ses-p", T, P, "dev-re-p", "active", "melding zzre-person"],
    ["ses-q", T, Q, "dev-re-q", "active", "melding som beholdes"],
    ["ses-q2", T, Q, "dev-re-q", "closed", "melding zzre-samtale"],
    ["ses-u", U, P, "dev-re-u", "closed", "annen tenant beholdes"]
  ]) {
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, $5)", [session, tenant, person, device, status]);
    await admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ($1, $2, $3, 'user', $4)", [`msg-${session}`, tenant, session, text]);
  }
  for (const [source, tenant, ref] of [["src-p", T, "ses-p"], ["src-q", T, "ses-q"], ["src-u", U, "ses-u"], ["src-c", C, "doc-c"]]) {
    await admin.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ($1, $2, 'conversation', $3, 'internal')", [source, tenant, ref]);
  }
  await item("mi-p-personal", T, "personal", P, "src-p", "zzre-person privat");
  await item("mi-p-home", T, "home", P, "src-p", "zzre-person hjemme");
  await item("mi-q-personal", T, "personal", Q, "src-q", "annen person beholdes");
  await item("mi-q-health-old", T, "health", Q, "src-q", "zzre-helse gammel");
  await item("mi-u", U, "personal", P, "src-u", "annen tenant beholdes");
  await admin.query("INSERT INTO memory_versions (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind) VALUES ('mi-p-personal', $1, 'personal', 1, 'mi-p-personal', 'zzre-person gammel versjon', now() - interval '1 day', now(), 'superseded')", [T]);
  await admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ('task-re', $1, $2, 'zzre-person oppgave', 'completed', '{}')", [T, P]);
  await admin.query("INSERT INTO artifacts (artifact_id, task_id, tenant_id, kind, name, content) VALUES ('art-re', 'task-re', $1, 'text', 'n', 'zzre-person resultat')", [T]);
  await knowledgeDocument("kd-erase", "slettes.md", "zzre-dokument");
  await knowledgeDocument("kd-resync", "gjen.md", "zzre-dokument gammel id");
  await knowledgeDocument("kd-keep", "beholdes.md", "beholdt dokument");

  dirBefore = await backup(admin);
  // En sletting FØR sikkerhetskopien, og så nytt innhold i samme område: den skal aldri gjenanvendes på det nye innholdet.
  const space = await erase({ type: "memory_space", tenant_id: T, memory_space_id: "health" });
  await item("mi-q-health-new", T, "health", Q, "src-q", "nytt helseinnhold beholdes");
  dirBackup = await backup(admin);
  // Sletting ETTER sikkerhetskopien: det er disse restore må utføre på nytt.
  const person = await erase({ type: "person", tenant_id: T, person_id: P });
  const document = await erase({ type: "knowledge_document", tenant_id: T, knowledge_document_id: "kd-erase" });
  const conversation = await erase({ type: "conversation", tenant_id: T, session_id: "ses-q2" });
  // Samme eksterne dokument under en NY id (synkronisert på nytt etter sikkerhetskopien), så slettet: i sikkerhetskopien ligger det under den gamle id-en, og bare slette-fingeravtrykket treffer det.
  await admin.query("DELETE FROM knowledge_embeddings WHERE knowledge_document_id = 'kd-resync'");
  await admin.query("DELETE FROM knowledge_documents WHERE knowledge_document_id = 'kd-resync'");
  await knowledgeDocument("kd-resync-2", "gjen.md", "zzre-dokument ny id");
  const resynced = await erase({ type: "knowledge_document", tenant_id: T, knowledge_document_id: "kd-resync-2" });
  ids = { space, person, document, conversation, resynced };
  dirNewer = await backup(admin);
}, 600_000);

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  await stop?.();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
}, 120_000);

/** Felles fasit etter en gjenoppretting med NYERE journal. */
async function expectErasuresReapplied(target: pg.Pool): Promise<void> {
  for (const marker of ["zzre-person", "zzre-dokument", "zzre-samtale", "zzre-helse"]) expect(await marked(target, marker), marker).toBe(0);
  expect((await target.query("SELECT memory_item_id AS id FROM memory_items ORDER BY 1")).rows.map((r) => r.id)).toEqual(["mi-q-health-new", "mi-q-personal", "mi-u"]);
  expect((await target.query("SELECT knowledge_document_id AS id FROM knowledge_documents")).rows.map((r) => r.id)).toEqual(["kd-keep"]);
  expect(await count(target, "SELECT count(*)::int AS n FROM knowledge_embeddings WHERE knowledge_document_id IN ('kd-erase', 'kd-resync')")).toBe(0);
  expect(await count(target, "SELECT count(*)::int AS n FROM memory_versions")).toBe(0);
  expect(await count(target, "SELECT count(*)::int AS n FROM messages WHERE content = 'melding som beholdes' OR content = 'annen tenant beholdes'")).toBe(2);
  const requests = (await target.query("SELECT request_id, status FROM erasure_requests WHERE tenant_id = $1", [T])).rows;
  expect(requests.map((r) => r.request_id).sort()).toEqual([ids.space, ids.person, ids.document, ids.conversation, ids.resynced].sort());
  expect(requests.every((r) => r.status === "completed")).toBe(true);
  expect(await count(target, "SELECT count(*)::int AS n FROM erasure_fingerprints WHERE erasure_request_id = ANY($1::text[])", [[ids.document, ids.resynced]])).toBe(2);
}

describe("restore gjenanvender slettinger", () => {
  it("fra den gjeldende databasens journal: slettet innhold er borte, annet innhold står, og det registreres i revisjonsloggen", async () => {
    const target = await freshDatabase("jarvis_t_database");
    const result = await restore(dirBackup, target, { kind: "database", pool: admin });
    // Fasiten for hva som ble fjernet er det slettingene selv tellet (jobbinnholdet tømmes og telles ikke som slettede rader).
    const recorded = await admin.query<{ record_counts: Record<string, number> }>("SELECT record_counts FROM erasure_requests WHERE request_id = ANY($1::text[])", [[ids.person, ids.document, ids.conversation]]);
    const expectedRows = recorded.rows.flatMap((r) => Object.entries(r.record_counts)).reduce((sum, [table, n]) => (table === "tasks_content" ? sum : sum + n), 0);
    expect(recorded.rows.some((r) => (r.record_counts["tasks_content"] ?? 0) > 0)).toBe(true);
    expect(result.erasures).toMatchObject({ ledger: "database", erasures_reapplied: 4, rows_removed: expectedRows, knowledge_documents_removed: 1 });
    await expectErasuresReapplied(target);
    const trace = await auditTrace(target, T);
    expect(trace).toHaveLength(1);
    expect(trace[0]).toMatchObject({ person_id: "system-restore", reason: "ledger_database" });
    expect(trace[0].payload).toMatchObject({ ledger: "database", erasures_reapplied: 4, rows_removed: expectedRows, knowledge_documents_removed: 1 });
    expect(trace[0].payload.request_ids.sort()).toEqual([ids.person, ids.document, ids.conversation, ids.resynced].sort());
    expect((await auditTrace(target, U))[0].payload).toMatchObject({ erasures_reapplied: 0, rows_removed: 0 });
    const runtime = createPool({ host: "127.0.0.1", port, database: "jarvis_t_database", user: "jarvis_re_rt", password: "pw2" });
    pools.push(runtime);
    expect((await verifyAuditTenant(runtime, T)).violation_count).toBe(0);
  });

  it("fra en nyere sikkerhetskopis journal (den gamle databasen finnes ikke)", async () => {
    const target = await freshDatabase("jarvis_t_backup");
    const result = await restore(dirBackup, target, { kind: "backup", dir: dirNewer });
    expect(result.erasures).toMatchObject({ ledger: "backup", erasures_reapplied: 4, knowledge_documents_removed: 1 });
    await expectErasuresReapplied(target);
    expect((await auditTrace(target, T))[0].reason).toBe("ledger_backup");
  });

  it("uten nyere journal gjelder bare sikkerhetskopiens egen, og det står i loggen (slettinger etter kopien kan komme tilbake)", async () => {
    const target = await freshDatabase("jarvis_t_none");
    const result = await restore(dirBackup, target, { kind: "none" });
    expect(result.erasures).toMatchObject({ ledger: "none", erasures_reapplied: 0 });
    expect(await marked(target, "zzre-person")).toBeGreaterThan(0);
    expect((await auditTrace(target, T))[0].reason).toBe("ledger_none");
  });

  it("en sletting som fullføres MENS sikkerhetskopien tas, gjenanvendes (journalen leses før dataene)", async () => {
    await item("mi-c", C, "personal", P, "src-c", "zzre-samtidig");
    let erased = false;
    const racing = new Proxy(admin, {
      get(target, prop) {
        if (prop === "query") {
          return async (...args: unknown[]) => {
            const result = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
            const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
            if (!erased && text === "SELECT * FROM memory_items") {
              erased = true;
              await erase({ type: "memory_space", tenant_id: C, memory_space_id: "personal" });
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    }) as pg.Pool;
    const dir = await backup(racing);
    expect(erased).toBe(true);
    expect((await readFile(join(dir, "memory_items.ndjson"), "utf8"))).toContain("zzre-samtidig");
    const target = await freshDatabase("jarvis_t_race");
    await restore(dir, target, { kind: "database", pool: admin });
    expect(await marked(target, "zzre-samtidig")).toBe(0);
  });

  it("etter gjenanvendelsen er transaksjonen tilbake til admin-rollen, uten slette-unntaket", async () => {
    const target = await freshDatabase("jarvis_t_settings");
    await restore(dirBackup, target, { kind: "none" });
    const client = await target.connect();
    try {
      await client.query("BEGIN");
      await applyErasureLedger(client, await readErasureLedger({ kind: "database", pool: admin }));
      const settings = await client.query<{ role: string; erasing: string; spaces: string }>("SELECT current_user AS role, coalesce(current_setting('jarvis.erasure_in_progress', true), '') AS erasing, coalesce(current_setting('jarvis.memory_spaces', true), '') AS spaces");
      expect(settings.rows[0]).toEqual({ role: "postgres", erasing: "", spaces: "" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("feiler gjenanvendelsen, er gjenopprettingen ikke fullført", () => {
  it("uten valg av journal gjenopprettes ingenting", async () => {
    const target = await freshDatabase("jarvis_t_required");
    await expect(new BackupService(admin).restore(dirBackup, target, undefined as never)).rejects.toThrow("restore_erasure_ledger_required");
    expect(await tenantCount(target)).toBe(0);
  });

  it("en journal som ikke er nyere enn sikkerhetskopien avvises", async () => {
    const target = await freshDatabase("jarvis_t_older");
    await expect(restore(dirBackup, target, { kind: "backup", dir: dirBefore })).rejects.toThrow("restore_erasure_ledger_older_than_backup");
    expect(await tenantCount(target)).toBe(0);
  });

  it("en journal som ikke kan leses (app-rollen ser ingen rader) eller mangler filer avvises", async () => {
    const target = await freshDatabase("jarvis_t_unreadable");
    await expect(restore(dirBackup, target, { kind: "database", pool: app })).rejects.toThrow("restore_erasure_ledger_unreadable");
    const empty = await mkdtemp(join(tmpdir(), "re-bk-empty-"));
    dirs.push(empty);
    await expect(restore(dirBackup, target, { kind: "backup", dir: empty })).rejects.toThrow("restore_erasure_ledger_files_missing");
    expect(await tenantCount(target)).toBe(0);
  });

  it("en ugyldig journalrad stopper hele gjenopprettingen", async () => {
    const target = await freshDatabase("jarvis_t_invalid");
    // Omfanget må stemme med raden det står på: både tenanten og typen.
    for (const [id, change] of [[ids.person, { tenant_id: U }], [ids.conversation, { type: "memory_space", memory_space_id: "personal", session_id: undefined }]] as const) {
      const broken = await mkdtemp(join(tmpdir(), "re-bk-broken-"));
      dirs.push(broken);
      await cp(dirNewer, broken, { recursive: true });
      const file = join(broken, "erasure_requests.ndjson");
      const rows = (await readFile(file, "utf8")).split("\n").map((line) => JSON.parse(line) as { request_id: string; scope_summary: Record<string, unknown> });
      for (const row of rows) if (row.request_id === id) row.scope_summary = JSON.parse(JSON.stringify({ ...row.scope_summary, ...change })) as Record<string, unknown>;
      await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");
      await expect(restore(dirBackup, target, { kind: "backup", dir: broken }), id).rejects.toThrow("restore_erasure_ledger_invalid");
    }
    expect(await tenantCount(target)).toBe(0);
  });

  it("en sletting som feiler i databasen ruller tilbake alt", async () => {
    const target = await freshDatabase("jarvis_t_denied");
    await target.query("REVOKE DELETE ON memory_items FROM jarvis_app");
    await expect(restore(dirBackup, target, { kind: "database", pool: admin })).rejects.toThrow(/permission denied/);
    expect(await tenantCount(target)).toBe(0);
  });

  it("en sletting som ikke tømmer omfanget ruller tilbake alt", async () => {
    const target = await freshDatabase("jarvis_t_incomplete");
    await target.query("CREATE FUNCTION keep_rows() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$");
    await target.query("CREATE TRIGGER keep_rows BEFORE DELETE ON memory_items FOR EACH ROW EXECUTE FUNCTION keep_rows()");
    await expect(restore(dirBackup, target, { kind: "database", pool: admin })).rejects.toThrow("restore_erasure_incomplete");
    expect(await tenantCount(target)).toBe(0);
  });
});

describe("reapply-erasures for en database gjenopprettet med pg_dump", () => {
  const script = fileURLToPath(new URL("../scripts/reapply-erasures.ts", import.meta.url));
  const run = (database: string, args: readonly string[]) =>
    spawnSync(process.execPath, ["--experimental-transform-types", script, ...args], {
      env: { PATH: process.env["PATH"], JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: database, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "pw" },
      encoding: "utf8",
      timeout: 120_000
    });

  it("utfører slettingene fra en annen database og avslutter 0; feil bruk og feil journal avslutter ikke-null og endrer ingenting", async () => {
    const target = await freshDatabase("jarvis_t_cli");
    await restore(dirBackup, target, { kind: "none" });
    expect(await marked(target, "zzre-person")).toBeGreaterThan(0);

    for (const args of [[], ["--ledger-db", "jarvis_t_cli"], ["--no-newer-ledger", "x"]]) expect(run("jarvis_t_cli", args).status, args.join(" ")).toBe(2);
    const missing = run("jarvis_t_cli", ["--ledger-backup", "/nonexistent"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("restore_erasure_ledger_files_missing");
    expect(await marked(target, "zzre-person")).toBeGreaterThan(0);

    const done = run("jarvis_t_cli", ["--ledger-db", "jarvis_source"]);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain('"msg":"restore_erasures_reapplied"');
    await expectErasuresReapplied(target);
    expect((await auditTrace(target, T)).map((r) => r.reason)).toEqual(["ledger_none", "ledger_database"]);
  });

  /** Gjenoppretter `dirBackup` uten journal i en ny base: det en databasedump gir (basen er ikke registrert). */
  async function restoredDump(name: string): Promise<pg.Pool> {
    const target = await freshDatabase(name);
    await restore(dirBackup, target, { kind: "none" });
    await target.query("DELETE FROM database_registration");
    return target;
  }
  const registered = (pool: pg.Pool): Promise<number> => count(pool, "SELECT count(*)::int AS n FROM database_registration");
  const done = (pool: pg.Pool): Promise<number> => count(pool, "SELECT count(*)::int AS n FROM erasure_requests WHERE status = 'completed'");

  it("en journal som ikke går forbi basen (tom, samme kopi eller en annen historie) avvises uten å endre noe, med begge tidspunktene", async () => {
    const target = await restoredDump("jarvis_t_journal");
    const before = await marked(target, "zzre-person");
    const completed = await done(target); // kun slettingen fra før sikkerhetskopien
    const empty = await freshDatabase("jarvis_t_journal_empty");
    const same = await restoredDump("jarvis_t_journal_same");
    for (const [database, code] of [["jarvis_t_journal_empty", "restore_erasure_ledger_missing_newest_row"], ["jarvis_t_journal_same", "restore_erasure_ledger_not_newer"]] as const) {
      const refused = run("jarvis_t_journal", ["--ledger-db", database]);
      expect(refused.status, database).toBe(1);
      const report = JSON.parse(refused.stderr.trim().split("\n").pop()!) as { reason: string; ledger_newest_at: string | null; target_newest_at: string | null };
      expect(report.reason, database).toBe(code);
      expect(report.target_newest_at).not.toBeNull();
      expect(report.ledger_newest_at === null).toBe(database === "jarvis_t_journal_empty");
    }
    const older = run("jarvis_t_journal", ["--ledger-backup", dirBefore]);
    expect(older.status).toBe(1);
    expect(older.stderr).toContain("restore_erasure_ledger_missing_newest_row");
    expect(await marked(target, "zzre-person")).toBe(before);
    expect(await done(target)).toBe(completed);
    expect(await registered(target)).toBe(0);
    await empty.query("SELECT 1");
    await same.query("SELECT 1");
  });

  it("en annen historie med de samme radnumrene (annet tidspunkt eller annen type) godtas ikke som journal", async () => {
    const target = await restoredDump("jarvis_t_fork_target");
    const fork = await restoredDump("jarvis_t_fork");
    const shared = (await count(fork, "SELECT max(audit_id)::int AS n FROM audit_events WHERE type <> 'security.restore_erasures_reapplied'"));
    await withTenantTransaction(fork, T, (client) => writeAudit(client, identity(T), { type: "memory_data.erase_requested", payload: {} }));
    // Revisjonsraden kan ikke endres, heller ikke av superbrukeren: vakten slås av for akkurat denne kladdebasen.
    await fork.query("ALTER TABLE audit_events DISABLE TRIGGER USER");
    const rewrite = (set: string): Promise<unknown> => fork.query(`UPDATE audit_events SET ${set} WHERE audit_id = $1`, [shared]);
    for (const set of ["at = at - interval '1 hour'", "at = at + interval '1 hour', type = type || '.annen'"]) {
      await rewrite(set);
      const refused = run("jarvis_t_fork_target", ["--ledger-db", "jarvis_t_fork"]);
      expect(refused.status, set).toBe(1);
      expect(refused.stderr, set).toContain("restore_erasure_ledger_missing_newest_row");
    }
    expect(await registered(target)).toBe(0);
  });

  it("en base uten revisjonsrader eller fra før migrasjon 317 avvises", async () => {
    const blank = await freshDatabase("jarvis_t_blank");
    const refused = run("jarvis_t_blank", ["--ledger-db", "jarvis_source"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("restore_target_has_no_audit_rows");
    expect(await registered(blank)).toBe(0);
    await blank.query("DROP TABLE database_registration");
    const old = run("jarvis_t_blank", ["--ledger-db", "jarvis_source"]);
    expect(old.status).toBe(1);
    expect(old.stderr).toContain("restore_target_not_migrated");
  });

  it("en nyere logisk sikkerhetskopi godtas, basen registreres og det skrives ut hvor ny journalen var", async () => {
    const target = await restoredDump("jarvis_t_cli_backup");
    const accepted = run("jarvis_t_cli_backup", ["--ledger-backup", dirNewer]);
    expect(accepted.status, accepted.stderr).toBe(0);
    const report = JSON.parse(accepted.stdout.trim().split("\n").pop()!) as { ledger_newest_at: string; target_newest_at: string };
    expect(Date.parse(report.ledger_newest_at)).toBeGreaterThan(Date.parse(report.target_newest_at));
    await expectErasuresReapplied(target);
    // Kvitteringens liste over det beholdte følger med journalen inn i den gjenopprettede basen.
    expect(await count(target, "SELECT count(*)::int AS n FROM erasure_requests WHERE retained IS NOT NULL")).toBeGreaterThan(0);
    expect(await registered(target)).toBe(1);
  });

  it("uten nyere journal (uttrykkelig erklært) registreres basen uten at noe gjenanvendes", async () => {
    const target = await restoredDump("jarvis_t_cli_none");
    const accepted = run("jarvis_t_cli_none", ["--no-newer-ledger"]);
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(accepted.stdout).toContain('"erasures_reapplied":0');
    expect(await marked(target, "zzre-person")).toBeGreaterThan(0);
    expect(await registered(target)).toBe(1);
  });

  it("en gjenanvendelse som feiler etter at noe er slettet, etterlater ingenting: basen er uendret og ikke registrert", async () => {
    const target = await restoredDump("jarvis_t_late");
    const before = await marked(target, "zzre-person");
    await target.query("CREATE FUNCTION keep_rows() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$");
    await target.query("CREATE TRIGGER keep_rows BEFORE DELETE ON memory_items FOR EACH ROW EXECUTE FUNCTION keep_rows()");
    const messages = await count(target, "SELECT count(*)::int AS n FROM messages");
    const completed = await done(target);
    const failed = run("jarvis_t_late", ["--ledger-db", "jarvis_source"]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("restore_erasure_incomplete");
    expect(await marked(target, "zzre-person")).toBe(before);
    expect(await count(target, "SELECT count(*)::int AS n FROM messages")).toBe(messages);
    expect(await done(target)).toBe(completed);
    expect(await registered(target)).toBe(0);
  });
});
