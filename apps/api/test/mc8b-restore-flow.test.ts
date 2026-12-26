import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySpaceSchema, serializeMemorySpaces, type IdentityContext, type MemorySpace } from "@jarvis/contracts";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DeterministicEntityExtractor, KnowledgeEntityIndexer, KnowledgeSyncService, type KnowledgeListResult, type KnowledgeRecord, type KnowledgeSource } from "@jarvis/knowledge";
import { LocalHashEmbedding, MemoryWriter, RuleBasedExtractor, type SourceRef } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { runBackup } from "../../../ops/backup/lib/backup.mjs";
import { ISOLATION_SQL_PATH, loadIsolationClasses, runPostRestoreIsolation, type IsolationResult } from "../../../ops/backup/lib/post-restore-isolation.mjs";
import { makeRunner, type PgRunner } from "../../../ops/backup/lib/runner.mjs";
import { runRestoreVerify, type RestoreVerifyReport } from "../../../ops/backup/lib/restore-verify.mjs";
import { seedTenant, startVisionDb, type VisionDb } from "../../../modules/vision/test/support/harness.ts";

/**
 * WP-MC8b DA6: FLYT 2 - sikkerhetskopi -> restore i en ANNEN Postgres-klynge -> isolasjonsbevis, med ekte tjenester og ekte verktøy (pg_dump/pg_restore/age/psql), ikke fakes.
 *
 *  1. To org (A og B) får data gjennom EKTE tjenester (MemoryWriter, KnowledgeSyncService, writeAudit) i en migrert kilde-klynge (+ en andre, ikke-Jarvis database i samme klynge).
 *  2. `runBackup` lager et ekte, age-kryptert sett (globals + én dump per database + manifest med radtall). `runRestoreVerify` gjenoppretter det i en TOM, separat klynge og sammenligner
 *     tabeller og radtall - og kjører så isolasjonsbeviset (`post-restore-isolation.sql`) som runtime-rollen mot den gjenopprettede databasen.
 *  3. Beviset er ikke tomt: antallet skjulte rader stemmer med en UAVHENGIG telling som superuser, og samme dom/tellere gis på kilden og på den gjenopprettede databasen.
 *  4. MUTANTER: hvert brudd i denne listen (RLS av/ikke tvunget, BYPASSRLS på gruppe- og innloggingsrolle, `USING (true)` (også på en minne-lignende tabell, der rom-porten står igjen), bred policy, droppet policy, TRUNCATE, eier = runtime, visning, forelder med superuser,
 *     NULL-bar tenant_id, droppet FK, ukjent tabell, skrivbar GLOBAL, PLATFORM-tilgang utover unntaket, USER_OWNED-lekkasje, RLS av på person_tenants, utvidet WITH CHECK, UPDATE uten WITH CHECK,
 *     omdøpt tenant_id, people-lekkasje uten RLS på person_tenants, og en fiendtlig `public.iso_v` som ville svelget funnene hvis search_path lot `public` gå foran) gjøres på den gjenopprettede
 *     databasen og MÅ gi `ok: false` med riktig regel; tilbakestilling gir ren dom igjen. I tillegg: oppdelte (riktige) policyer gir ren dom, `own_rows_visible` stemmer med en uavhengig telling, og et
 *     skript der en setning feiler stopper (ON_ERROR_STOP).
 *  5. Ende-til-ende: et brudd i KILDEN (BYPASSRLS på appens gruppe-rolle) følger med sikkerhetskopien og stoppes av `runRestoreVerify` selv (`ok: false`, `stage: "isolation"`), selv om restoren stemmer med manifestet.
 *
 * Ikke bevist her (NOT VERIFIED): kjøring på NAS med Docker-runner (`mode: docker/container`), restore av et ekte produksjonssett, og at roller/passord på den ekte scratch-serveren er slik som her.
 */
const A = "mc8b-r-a";
const B = "mc8b-r-b";
const LOGIN = "jarvis_mc8bsrc_app"; // innloggingsrollen startVisionDb lager for prefikset `mc8bsrc` (medlem av jarvis_app)
const SPACES: MemorySpace[] = ["personal", "business"];
const TRUSTED: SourceRef = { kind: "manual", ref: "seed", trust: "internal" };
const embedding = new LocalHashEmbedding();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
/** Baseline-unntakene fra MC8a-manifestet som skriptet kan produsere (alle unntatt `tenant_index_missing`, som er ytelse og ikke sjekkes etter restore). */
const KNOWN = [...loadIsolationClasses().exceptions].filter((k) => !k.startsWith("tenant_index_missing|")).length;

let work = "";
let src: VisionDb;
let srcRunner: PgRunner;
let scratch: { port: number; stop: () => Promise<void> };
let scratchRunner: PgRunner;
let scratchPool: pg.Pool; // superuser mot den gjenopprettede databasen (kun for mutantene og den uavhengige tellingen)
let identityFile = "";
let recipient = "";
let setDir = "";
let report1: RestoreVerifyReport;
let scratchDb = "";

const identity = (tenant: string, space: MemorySpace): IdentityContext => ({ person_id: `${tenant}-owner`, tenant_id: tenant, memory_space_id: space, session_id: `sess-${tenant}`, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" });
const cand = (space: MemorySpace, subject: string, content: string) => ({ space, type: "semantic" as const, subject, content, confidence: 0.9 });
const knowledgeSource = (instance: string, content: string): KnowledgeSource => ({
  source_type: "filesystem",
  source_instance_id: instance,
  list: async (): Promise<KnowledgeListResult> => ({
    skipped: [],
    records: [
      { source_type: "filesystem", source_instance_id: instance, external_id: "doc1", canonical_uri: `test://${instance}/doc1`, title: "doc1", content, content_type: "text/plain", content_hash: sha(content), modified_at: null, metadata: {} } satisfies KnowledgeRecord
    ]
  })
});

async function seedOrg(tenant: string): Promise<void> {
  const ids = await seedTenant(src, tenant);
  const writer = new MemoryWriter(src.app, embedding, new RuleBasedExtractor(), new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }));
  for (const space of SPACES) await writer.apply(identity(tenant, space), TRUSTED, cand(space, `${tenant}.${space}`, `Faktum i ${space}-rommet hos ${tenant}: kolibri77 ${tenant}.`));
  await new KnowledgeSyncService(src.app, embedding).sync(identity(tenant, "personal"), "personal", knowledgeSource(`fs:${tenant}`, `Kontrakt for ${tenant} med kolibri77.`), {
    entity_indexer: new KnowledgeEntityIndexer({ extractor: new DeterministicEntityExtractor({ repos: [] }), known_cache_ms: 0 })
  });
  await withTenantTransaction(src.app, tenant, (client) => writeAudit(client, { tenant_id: tenant, person_id: ids.owner }, { type: "mc8b_restore_seed", decision: "ALLOW", reason: `seed ${tenant}`, payload: { n: 1 } }));
  await src.admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}`, tenant, ids.owner]);
  await src.admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`sess-${tenant}`, tenant, ids.owner, `dev-${tenant}`]);
  await src.admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ($1, $2, $3, 'user', $4)", [`msg-${tenant}`, tenant, `sess-${tenant}`, `melding fra ${tenant}`]);
}

function isolationOf(report: RestoreVerifyReport, database: string): IsolationResult {
  const entry = report.databases.find((d) => d.database === database);
  if (entry === undefined) throw new Error(`rapporten har ingen database ${database}`);
  if ("skipped" in entry.isolation) throw new Error(`isolasjonsbeviset ble hoppet over for ${database}`);
  return entry.isolation;
}

/** ALLE reglene med ukjente funn (`by_rule` teller alle; `violations` er bare et utvalg). */
const rulesOf = (res: IsolationResult): string[] => Object.keys(res.by_rule ?? {}).sort();
const exec = async (statements: string[]): Promise<void> => {
  for (const sql of statements) await scratchPool.query(sql);
};

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "mc8b-restore-flow-"));
  src = await startVisionDb("mc8bsrc");
  await seedOrg(A);
  await seedOrg(B);
  // en andre database i samme klynge som IKKE er Jarvis-databasen (slik infisical/langfuse er i det ekte settet)
  await src.admin.query("CREATE DATABASE mc8b_other");
  const other = new pg.Client({ host: "127.0.0.1", port: src.port, database: "mc8b_other", user: "postgres", password: "pw" });
  await other.connect();
  await other.query("CREATE TABLE notes (id int PRIMARY KEY, body text)");
  await other.query("INSERT INTO notes VALUES (1, 'a'), (2, 'b')");
  await other.end();

  identityFile = join(work, "identity.txt");
  execFileSync("age-keygen", ["-o", identityFile], { stdio: ["ignore", "ignore", "ignore"] });
  recipient = execFileSync("age-keygen", ["-y", identityFile], { encoding: "utf8" }).trim();

  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc8bscratch-"));
  scratch = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })); // TOM klynge: ingen migrasjoner, ingen egne databaser
  srcRunner = makeRunner({ mode: "direct", host: "127.0.0.1", port: src.port, user: "postgres", password: "pw" });
  scratchRunner = makeRunner({ mode: "direct", host: "127.0.0.1", port: scratch.port, user: "postgres", password: "pw" });

  const made = await runBackup({ runner: srcRunner, databases: ["jarvis_test", "mc8b_other"], outDir: join(work, "sets"), recipient, now: new Date("2026-12-16T10:00:00Z") });
  setDir = made.setDir;
  report1 = await runRestoreVerify({ setDir, identityFile, scratchRunner, keepScratch: true, now: new Date("2026-12-16T10:05:00Z") });
  scratchDb = "restore_verify_jarvis_test_20261216t100500z";
  scratchPool = new pg.Pool({ host: "127.0.0.1", port: scratch.port, database: scratchDb, user: "postgres", password: "pw", max: 2 });
  scratchPool.on("error", () => undefined);
}, 420_000);

afterAll(async () => {
  await scratchPool?.end().catch(() => undefined);
  await scratch?.stop().catch(() => undefined);
  await src?.stop().catch(() => undefined);
}, 60_000);

describe("FLYT 2: sikkerhetskopi -> restore i en annen klynge -> isolasjonsbevis", () => {
  it("restoren stemmer med manifestet og isolasjonsbeviset går grønt for Jarvis-databasen (den andre databasen får ikke beviset)", () => {
    expect(report1.error).toBeUndefined();
    expect(report1).toMatchObject({ ok: true, stage: "complete" });
    expect(report1.databases.map((d) => [d.database, d.ok])).toEqual([["jarvis_test", true], ["mc8b_other", true]]);
    const iso = isolationOf(report1, "jarvis_test");
    expect(iso, JSON.stringify(iso.violations)).toMatchObject({ ok: true, violations: [], violations_total: 0, runtime_role: "jarvis_app" });
    expect(iso.known_exceptions).toBe(KNOWN); // 7 PLATFORM-tilganger + people WITH CHECK + audit_events uten FK + wallester tenant_id: nøyaktig manifestets baseline-unntak (minus tenant_index_missing = ytelse)
    expect(iso.roles_checked).toEqual(["jarvis_app", LOGIN]); // innloggingsrollen kom med globals.sql i settet, med medlemskap
    expect(iso.tables_present).toBeGreaterThanOrEqual(216);
    expect(report1.databases[1]?.isolation).toMatchObject({ skipped: true });
    expect(report1.databases[0]?.total_rows_expected).toBeGreaterThan(30);
  });

  it("beviset er ikke tomt: de skjulte radene stemmer med en uavhengig telling som superuser, og runtime-rollene så sine egne rader", async () => {
    const iso = isolationOf(report1, "jarvis_test");
    const c = iso.counts as Record<string, number>;
    expect(c).toMatchObject({ contexts: 4, real_tenants_used: 2, roles_probed: 2, unreadable_probes: 0 });
    expect(c["org_tables_probed"]).toBeGreaterThanOrEqual(170);
    expect(c["probes"]).toBe((c["org_tables_probed"] as number) * 4 * 2 + (c["user_tables_probed"] as number) * 4 * 2);
    // fasit: for hver ORG_OWNED-tabell i den gjenopprettede databasen, rader totalt og per tenant, uten RLS (superuser)
    const present = new Set(((await scratchPool.query("SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id'")).rows as Array<{ table_name: string }>).map((r) => r.table_name));
    const orgTables = loadIsolationClasses().classes.ORG_OWNED.filter((t) => present.has(t));
    expect(orgTables.length).toBe(c["org_tables_probed"]);
    let total = 0;
    let ownA = 0;
    let ownB = 0;
    for (const table of orgTables) {
      const r = (await scratchPool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE tenant_id = $1)::int AS a, count(*) FILTER (WHERE tenant_id = $2)::int AS b FROM public."${table}"`, [A, B])).rows[0] as { n: number; a: number; b: number };
      total += r.n;
      ownA += r.a;
      ownB += r.b;
    }
    expect(total).toBeGreaterThan(20);
    expect(ownA).toBeGreaterThan(5);
    expect(ownB).toBeGreaterThan(5);
    expect(c["rows_in_probed_tables"]).toBe(total);
    // som tenant A skjules alle rader som ikke er A sine, som tenant B alle som ikke er B sine; summert over de to rollene som ble prøvd. Må stemme NØYAKTIG med en telling uten RLS.
    expect(((await scratchPool.query("SELECT tenant_id FROM tenants ORDER BY tenant_id")).rows as Array<{ tenant_id: string }>).map((r) => r.tenant_id)).toEqual([A, B]);
    expect(c["foreign_rows_hidden"]).toBe((total - ownA + (total - ownB)) * 2);
    expect(c["own_rows_visible"]).toBeGreaterThan(0);
    expect(c["own_rows_visible"]).toBeLessThanOrEqual((ownA + ownB) * 2);
  });

  it("kilden og den gjenopprettede databasen gir samme dom og samme tellere (restoren bevarte alt som er relevant for isolasjon)", async () => {
    const onSource = await runPostRestoreIsolation(srcRunner, "jarvis_test");
    const restored = isolationOf(report1, "jarvis_test");
    expect(onSource).toMatchObject({ ok: true, violations_total: 0, known_exceptions: KNOWN });
    expect(restored.roles_checked).toEqual(onSource.roles_checked);
    expect(restored.tables_present).toBe(onSource.tables_present);
    expect(restored.counts).toEqual(onSource.counts);
  });
});

describe("MUTANTER på den gjenopprettede databasen: hvert brudd gir ok: false med riktig regel, og tilbakestilling gir ren dom", () => {
  interface Mutant {
    name: string;
    apply: string[];
    revert: string[];
    rules: string[];
    /** `true` = regelsettet skal være NØYAKTIG dette; ellers må det inneholde disse. */
    exact?: boolean;
    detail?: Array<{ rule: string; table: string | null; detail: RegExp }>;
  }
  const mutants: Mutant[] = [
    { name: "FORCE ROW LEVEL SECURITY fjernet", apply: ["ALTER TABLE cost_events NO FORCE ROW LEVEL SECURITY"], revert: ["ALTER TABLE cost_events FORCE ROW LEVEL SECURITY"], rules: ["rls_not_forced"], exact: true, detail: [{ rule: "rls_not_forced", table: "cost_events", detail: /^enabled,not-forced$/ }] },
    { name: "RLS slått av på audit_events", apply: ["ALTER TABLE audit_events DISABLE ROW LEVEL SECURITY"], revert: ["ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY", "ALTER TABLE audit_events FORCE ROW LEVEL SECURITY"], rules: ["cross_tenant_read", "rls_not_forced"], exact: true, detail: [{ rule: "cross_tenant_read", table: "audit_events", detail: /^jarvis_app:real_1=\d+ real_2=\d+ unknown_tenant=\d+ empty_context=\d+$/ }] },
    { name: "BYPASSRLS på innloggingsrollen", apply: [`ALTER ROLE ${LOGIN} BYPASSRLS`], revert: [`ALTER ROLE ${LOGIN} NOBYPASSRLS`], rules: ["cross_tenant_read", "runtime_role_unsafe"], exact: true, detail: [{ rule: "runtime_role_unsafe", table: null, detail: new RegExp(`^${LOGIN}:BYPASSRLS$`) }] },
    { name: "BYPASSRLS på appens gruppe-rolle", apply: ["ALTER ROLE jarvis_app BYPASSRLS"], revert: ["ALTER ROLE jarvis_app NOBYPASSRLS"], rules: ["cross_tenant_read", "runtime_role_unsafe"], exact: true, detail: [{ rule: "runtime_role_unsafe", table: null, detail: /^jarvis_app:BYPASSRLS$/ }] },
    { name: "policy USING (true) på audit_events", apply: ["CREATE POLICY mc8b_leak ON audit_events FOR SELECT USING (true)"], revert: ["DROP POLICY mc8b_leak ON audit_events"], rules: ["cross_tenant_read", "policy_scope", "policy_true"], exact: true, detail: [{ rule: "policy_true", table: "audit_events", detail: /^mc8b_leak:using$/ }] },
    {
      name: "policy USING (true) på memory_items (en minne-lignende tabell: tenant-porten borte, rom-porten står igjen; atferdsbeviset må åpne rommene for å se lekkasjen)",
      apply: ["CREATE POLICY mc8b_leak_space ON memory_items FOR SELECT USING (true)"],
      revert: ["DROP POLICY mc8b_leak_space ON memory_items"],
      rules: ["cross_tenant_read", "policy_scope", "policy_true"],
      exact: true,
      detail: [
        { rule: "cross_tenant_read", table: "memory_items", detail: /^jarvis_app:real_1=[1-9]\d* real_2=[1-9]\d* unknown_tenant=[1-9]\d* empty_context=[1-9]\d*$/ },
        { rule: "policy_true", table: "memory_items", detail: /^mc8b_leak_space:using$/ }
      ]
    },
    { name: "bred policy (tenant OR true)", apply: ["CREATE POLICY mc8b_wide ON audit_events FOR SELECT USING (tenant_id = current_setting('jarvis.tenant_id', true) OR true)"], revert: ["DROP POLICY mc8b_wide ON audit_events"], rules: ["cross_tenant_read", "policy_scope"], exact: true },
    {
      name: "tenant-policyen droppet",
      apply: ["DROP POLICY audit_events_tenant_isolation ON audit_events"],
      revert: ["CREATE POLICY audit_events_tenant_isolation ON audit_events FOR ALL USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true))"],
      rules: ["policy_coverage_missing"],
      exact: true,
      detail: [{ rule: "policy_coverage_missing", table: "audit_events", detail: /^SELECT,INSERT,UPDATE,DELETE$/ }]
    },
    { name: "DELETE på revisjonskjeden gitt til runtime-rollen (append-only-unntaket fra FK-regelen faller)", apply: ["GRANT DELETE ON audit_event_chain TO jarvis_app"], revert: ["REVOKE DELETE ON audit_event_chain FROM jarvis_app"], rules: ["tenant_fk_missing"], exact: true, detail: [{ rule: "tenant_fk_missing", table: "audit_event_chain", detail: /^$/ }] },
    { name: "UPDATE på én kolonne i sjekkpunktene gitt til innloggingsrollen (unntaket faller)", apply: [`GRANT UPDATE (root_hash) ON audit_checkpoints TO ${LOGIN}`], revert: [`REVOKE UPDATE (root_hash) ON audit_checkpoints FROM ${LOGIN}`], rules: ["tenant_fk_missing"], exact: true, detail: [{ rule: "tenant_fk_missing", table: "audit_checkpoints", detail: /^$/ }] },
    { name: "TRUNCATE gitt til runtime-rollen", apply: ["GRANT TRUNCATE ON audit_events TO jarvis_app"], revert: ["REVOKE TRUNCATE ON audit_events FROM jarvis_app"], rules: ["app_dangerous_privilege"], exact: true, detail: [{ rule: "app_dangerous_privilege", table: "audit_events", detail: /^TRUNCATE$/ }] },
    { name: "revisjonskjedens trigger på audit_events slått av (WP-MC13b)", apply: ["ALTER TABLE audit_events DISABLE TRIGGER audit_events_chain_trg"], revert: ["ALTER TABLE audit_events ENABLE TRIGGER audit_events_chain_trg"], rules: ["audit_guard_missing"], exact: true, detail: [{ rule: "audit_guard_missing", table: "audit_events", detail: /^audit_events_chain_trg:weakened$/ }] },
    { name: "append-only-vernet på audit_events gjort til ordinær trigger (virker ikke under replica)", apply: ["ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only"], revert: ["ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only"], rules: ["audit_guard_missing"], exact: true, detail: [{ rule: "audit_guard_missing", table: "audit_events", detail: /^audit_events_append_only:weakened$/ }] },
    { name: "vakten på sjekkpunktene borte (omdøpt)", apply: ["ALTER TRIGGER audit_checkpoints_guard_trg ON audit_checkpoints RENAME TO mc8b_renamed_guard"], revert: ["ALTER TRIGGER mc8b_renamed_guard ON audit_checkpoints RENAME TO audit_checkpoints_guard_trg"], rules: ["audit_guard_missing"], exact: true, detail: [{ rule: "audit_guard_missing", table: "audit_checkpoints", detail: /^audit_checkpoints_guard_trg:missing$/ }] },
    { name: "kjedetabellen borte (omdøpt) mens migrasjon 180 står som anvendt: vernet kreves fortsatt (WP-MC13b)", apply: ["ALTER TABLE audit_event_chain RENAME TO mc8b_chain_gone"], revert: ["ALTER TABLE mc8b_chain_gone RENAME TO audit_event_chain"], rules: ["audit_guard_missing"], detail: [{ rule: "audit_guard_missing", table: "audit_event_chain", detail: /^audit_event_chain_(stamp_trg|no_update_delete|no_truncate):missing$/ }] },
    { name: "tabellen eies av innloggingsrollen", apply: [`ALTER TABLE cost_events OWNER TO ${LOGIN}`], revert: ["ALTER TABLE cost_events OWNER TO postgres"], rules: ["app_dangerous_privilege", "owner_is_runtime"], exact: true, detail: [{ rule: "owner_is_runtime", table: "cost_events", detail: new RegExp(`^${LOGIN}$`) }] },
    { name: "visning i public (omgår RLS med eierens rettigheter)", apply: ["CREATE VIEW public.mc8b_leaky AS SELECT * FROM audit_events"], revert: ["DROP VIEW public.mc8b_leaky"], rules: ["unmanaged_relation"], exact: true, detail: [{ rule: "unmanaged_relation", table: "mc8b_leaky", detail: /^public\.mc8b_leaky:v$/ }] },
    { name: "innloggingsrollen er medlem av superuser-rollen", apply: [`GRANT postgres TO ${LOGIN}`], revert: [`REVOKE postgres FROM ${LOGIN}`], rules: ["runtime_parent_not_allowlisted", "runtime_role_unsafe"], detail: [{ rule: "runtime_role_unsafe", table: null, detail: /^parent:postgres:SUPERUSER/ }] },
    { name: "tenant_id gjort NULL-bar", apply: ["ALTER TABLE cost_events ALTER COLUMN tenant_id DROP NOT NULL"], revert: ["ALTER TABLE cost_events ALTER COLUMN tenant_id SET NOT NULL"], rules: ["tenant_id_nullable"], exact: true, detail: [{ rule: "tenant_id_nullable", table: "cost_events", detail: /^$/ }] },
    { name: "en ukjent tabell uten klasse (kunne holdt tenant-data)", apply: ["CREATE TABLE public.mc8b_stray (tenant_id text, body text)"], revert: ["DROP TABLE public.mc8b_stray"], rules: ["unclassified_table"], exact: true, detail: [{ rule: "unclassified_table", table: "mc8b_stray", detail: /^$/ }] },
    { name: "GLOBAL-tabell skrivbar for appen", apply: ["GRANT UPDATE ON capabilities TO jarvis_app"], revert: ["REVOKE UPDATE ON capabilities FROM jarvis_app"], rules: ["global_app_write"], exact: true, detail: [{ rule: "global_app_write", table: "capabilities", detail: /^UPDATE$/ }] },
    {
      name: "PLATFORM-tilgang utover det baseline-unntaket dekker (eksakt detalj)",
      apply: ["GRANT DELETE ON scheduler_state TO jarvis_app"],
      revert: ["REVOKE DELETE ON scheduler_state FROM jarvis_app"],
      rules: ["platform_app_access"],
      exact: true,
      detail: [{ rule: "platform_app_access", table: "scheduler_state", detail: /^SELECT,INSERT,UPDATE,DELETE$/ }]
    },
    { name: "USER_OWNED people lekker (ny USING (true))", apply: ["CREATE POLICY mc8b_people_leak ON people FOR SELECT USING (true)"], revert: ["DROP POLICY mc8b_people_leak ON people"], rules: ["cross_tenant_read", "policy_true"], exact: true, detail: [{ rule: "cross_tenant_read", table: "people", detail: /^jarvis_app:real_1=\d+/ }] },
    { name: "RLS slått av på person_tenants", apply: ["ALTER TABLE person_tenants DISABLE ROW LEVEL SECURITY"], revert: ["ALTER TABLE person_tenants ENABLE ROW LEVEL SECURITY", "ALTER TABLE person_tenants FORCE ROW LEVEL SECURITY"], rules: ["cross_tenant_read", "rls_not_forced"], exact: true },
    {
      name: "WITH CHECK bredt ut på en INSERT-policy (tenant OR true: kryss-tenant-skriving)",
      apply: ["CREATE POLICY mc8b_wide_insert ON audit_events FOR INSERT WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true) OR true)"],
      revert: ["DROP POLICY mc8b_wide_insert ON audit_events"],
      rules: ["policy_scope"],
      exact: true,
      detail: [{ rule: "policy_scope", table: "audit_events", detail: /^mc8b_wide_insert:check$/ }]
    },
    {
      name: "FOR ALL-policy med riktig USING men utvidet WITH CHECK",
      apply: ["CREATE POLICY mc8b_wide_all ON audit_events FOR ALL USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true) OR true)"],
      revert: ["DROP POLICY mc8b_wide_all ON audit_events"],
      rules: ["policy_scope"],
      exact: true,
      detail: [{ rule: "policy_scope", table: "audit_events", detail: /^mc8b_wide_all:check$/ }]
    },
    {
      name: "UPDATE-policy uten WITH CHECK",
      apply: ["CREATE POLICY mc8b_nocheck ON audit_events FOR UPDATE USING (tenant_id = current_setting('jarvis.tenant_id', true))"],
      revert: ["DROP POLICY mc8b_nocheck ON audit_events"],
      rules: ["policy_with_check_missing"],
      exact: true,
      detail: [{ rule: "policy_with_check_missing", table: "audit_events", detail: /^mc8b_nocheck$/ }]
    },
    {
      name: "ORG_OWNED-tabell uten tenant_id (kolonnen omdøpt)",
      apply: ["ALTER TABLE cost_events RENAME COLUMN tenant_id TO tenant_id_x"],
      revert: ["ALTER TABLE cost_events RENAME COLUMN tenant_id_x TO tenant_id"],
      rules: ["org_no_tenant_id", "policy_scope"],
      detail: [{ rule: "org_no_tenant_id", table: "cost_events", detail: /^$/ }]
    },
    {
      name: "people lekker OG RLS er av på person_tenants (medlemskapssjekken stoler ikke på RLS)",
      apply: ["ALTER TABLE person_tenants DISABLE ROW LEVEL SECURITY", "CREATE POLICY mc8b_people_leak_open ON people FOR SELECT USING (true)"],
      revert: ["DROP POLICY mc8b_people_leak_open ON people", "ALTER TABLE person_tenants ENABLE ROW LEVEL SECURITY", "ALTER TABLE person_tenants FORCE ROW LEVEL SECURITY"],
      rules: ["cross_tenant_read", "policy_true", "rls_not_forced"],
      exact: true,
      detail: [{ rule: "cross_tenant_read", table: "people", detail: /^jarvis_app:real_1=\d+/ }]
    },
    {
      name: "fiendtlig public.iso_v som svelger innsettinger (search_path må utelukke public, ellers blir et ekte brudd borte)",
      apply: ["CREATE TABLE public.iso_v (rule text, tbl text, detail text)", "CREATE RULE mc8b_swallow AS ON INSERT TO public.iso_v DO INSTEAD NOTHING", "ALTER TABLE cost_events NO FORCE ROW LEVEL SECURITY"],
      revert: ["DROP TABLE public.iso_v", "ALTER TABLE cost_events FORCE ROW LEVEL SECURITY"],
      rules: ["rls_not_forced", "unclassified_table"],
      exact: true,
      detail: [{ rule: "rls_not_forced", table: "cost_events", detail: /^enabled,not-forced$/ }]
    }
  ];

  it("utgangspunktet er rent (ingen ukjente brudd før mutantene)", async () => {
    const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
    expect(res, JSON.stringify(res.violations)).toMatchObject({ ok: true, violations_total: 0 });
  });

  it.each(mutants.map((m) => [m.name, m] as const))("%s", async (_name, m) => {
    await exec(m.apply);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok, JSON.stringify(res.violations?.slice(0, 5))).toBe(false);
      const rules = rulesOf(res);
      if (m.exact === true) expect(rules).toEqual([...m.rules].sort());
      else for (const r of m.rules) expect(rules).toContain(r);
      for (const d of m.detail ?? []) {
        const hit = (res.violations ?? []).find((v) => v.rule === d.rule && v.table === d.table);
        expect(hit, `${d.rule} på ${d.table}`).toBeDefined();
        expect(hit?.detail).toMatch(d.detail);
      }
    } finally {
      await exec(m.revert);
    }
  });

  it("kjedevernet kreves når kjeden finnes ELLER migrasjon 180 står som anvendt; uten begge (en backup fra før kjeden) kreves det ikke", async () => {
    const guards = async (): Promise<string[]> =>
      ((await runPostRestoreIsolation(scratchRunner, scratchDb)).violations ?? []).filter((v) => v.rule === "audit_guard_missing").map((v) => `${v.table}:${v.detail}`);
    const row = (await scratchPool.query("DELETE FROM schema_migrations WHERE name = '180_audit_chain.sql' RETURNING name, checksum")).rows[0] as { name: string; checksum: string | null };
    try {
      // kjeden finnes, raden i migrasjonstabellen er borte: vernet kreves fortsatt
      await exec(["ALTER TABLE audit_events DISABLE TRIGGER audit_events_chain_trg"]);
      try {
        expect(await guards()).toEqual(["audit_events:audit_events_chain_trg:weakened"]);
      } finally {
        await exec(["ALTER TABLE audit_events ENABLE TRIGGER audit_events_chain_trg"]);
      }
      await exec(["ALTER TABLE audit_event_chain RENAME TO mc8b_chain_gone"]);
      try {
        expect(await guards()).toEqual([]);
      } finally {
        await exec(["ALTER TABLE mc8b_chain_gone RENAME TO audit_event_chain"]);
      }
    } finally {
      await scratchPool.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [row.name, row.checksum]);
    }
  });

  it("en droppet tenant-FK gir tenant_fk_missing (FK-navnene leses og gjenopprettes uendret)", async () => {
    const fks = (await scratchPool.query(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.cost_events'::regclass AND contype = 'f' AND confrelid = 'public.tenants'::regclass`)).rows as Array<{ conname: string; def: string }>;
    expect(fks.length).toBeGreaterThan(0);
    for (const fk of fks) await scratchPool.query(`ALTER TABLE cost_events DROP CONSTRAINT "${fk.conname}"`);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["tenant_fk_missing"]);
      expect(res.violations).toContainEqual({ rule: "tenant_fk_missing", table: "cost_events", detail: "" });
    } finally {
      for (const fk of fks) await scratchPool.query(`ALTER TABLE cost_events ADD CONSTRAINT "${fk.conname}" ${fk.def}`);
    }
  });

  it("oppdelte policyer (egne SELECT-, INSERT-, UPDATE- og DELETE-policyer, riktig avgrenset) gir ren dom: en INSERT-policy har ingen USING og er ikke et brudd", async () => {
    const scope = "tenant_id = current_setting('jarvis.tenant_id', true)";
    await exec([
      "DROP POLICY audit_events_tenant_isolation ON audit_events",
      `CREATE POLICY mc8b_split_r ON audit_events FOR SELECT USING (${scope})`,
      `CREATE POLICY mc8b_split_a ON audit_events FOR INSERT WITH CHECK (${scope})`,
      `CREATE POLICY mc8b_split_w ON audit_events FOR UPDATE USING (${scope}) WITH CHECK (${scope})`,
      `CREATE POLICY mc8b_split_d ON audit_events FOR DELETE USING (${scope})`
    ]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res, JSON.stringify(res.violations)).toMatchObject({ ok: true, violations_total: 0 });
    } finally {
      await exec([
        "DROP POLICY mc8b_split_r ON audit_events",
        "DROP POLICY mc8b_split_a ON audit_events",
        "DROP POLICY mc8b_split_w ON audit_events",
        "DROP POLICY mc8b_split_d ON audit_events",
        `CREATE POLICY audit_events_tenant_isolation ON audit_events FOR ALL USING (${scope}) WITH CHECK (${scope})`
      ]);
    }
  });

  it("own_rows_visible stemmer NØYAKTIG med en uavhengig telling av det runtime-rollene ser, med rom-listen satt som appen selv setter den (romNAVN, ikke memory_spaces.memory_space_id)", async () => {
    const iso = isolationOf(report1, "jarvis_test");
    const present = new Set(((await scratchPool.query("SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id'")).rows as Array<{ table_name: string }>).map((r) => r.table_name));
    const orgTables = loadIsolationClasses().classes.ORG_OWNED.filter((t) => present.has(t));
    const spaces = serializeMemorySpaces(MemorySpaceSchema.options);
    let own = 0;
    let ownMemory = 0;
    const client = await scratchPool.connect();
    try {
      for (const role of ["jarvis_app", LOGIN]) {
        for (const tenant of [A, B]) {
          await client.query("BEGIN");
          await client.query(`SET LOCAL ROLE ${role}`);
          await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', $2, true)", [tenant, spaces]);
          for (const table of orgTables) {
            const n = ((await client.query(`SELECT count(*)::int AS n FROM public."${table}" WHERE tenant_id = $1`, [tenant])).rows[0] as { n: number }).n;
            own += n;
            if (table === "memory_items") ownMemory += n;
          }
          await client.query("ROLLBACK");
        }
      }
    } finally {
      client.release();
    }
    expect(own).toBeGreaterThan(0);
    // ikke vakuøst: de minne-lignende tabellene (RESTRICTIVE rom-policy) er med i tellingen. Med en rom-liste som ikke åpner noe (f.eks. memory_spaces.memory_space_id) ville de vært 0 her OG i skriptet, og likheten under gjelder da en tom mengde.
    const memoryRows = (await scratchPool.query("SELECT count(*) FILTER (WHERE tenant_id = $1)::int AS a, count(*) FILTER (WHERE tenant_id = $2)::int AS b FROM memory_items", [A, B])).rows[0] as { a: number; b: number };
    expect(memoryRows.a).toBeGreaterThanOrEqual(SPACES.length);
    expect(memoryRows.b).toBeGreaterThanOrEqual(SPACES.length);
    expect(ownMemory).toBe((memoryRows.a + memoryRows.b) * 2); // hver av de to rollene ser alle egne rader (superuser-fasit), i hvert rom
    expect((iso.counts as Record<string, number>)["own_rows_visible"]).toBe(own);
  });

  it("romlisten i skriptet er nøyaktig de sju romnavnene (MemorySpaceSchema = CHECK-en på memory_items.space i den gjenopprettede databasen): en avvikende liste feller", async () => {
    const sql = await readFile(fileURLToPath(new URL("../../../ops/backup/lib/post-restore-isolation.sql", import.meta.url)), "utf8");
    const declared = /v_spaces\s+text\s*:=\s*'([^']*)'/.exec(sql);
    expect(declared, "skriptet må sette v_spaces til en bokstavlig liste").not.toBeNull();
    const listed = (declared?.[1] ?? "").split(",").sort();
    expect(listed).toEqual([...MemorySpaceSchema.options].sort());
    const check = (await scratchPool.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.memory_items'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%space%'")).rows as Array<{ def: string }>;
    expect(check).toHaveLength(1);
    expect([...(check[0]?.def ?? "").matchAll(/'([a-z]+)'/g)].map((m) => m[1]).sort()).toEqual(listed);
  });

  it("et skript der en setning feiler stopper (ON_ERROR_STOP): exit ≠ 0 gir feilen fra psql, ikke «ingen rapport» etter at resten av skriptet kjørte", async () => {
    const failing = join(work, "failing-isolation.sql");
    await writeFile(failing, "SELECT 1/0;\nSELECT 'etterpå';\n");
    const res = await runPostRestoreIsolation(scratchRunner, scratchDb, { sqlPath: failing });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^isolasjonsskriptet feilet: psql script failed \(3\)/);
  });

  it("etter alle mutantene og tilbakestillingene er databasen ren igjen (mutantene lekket ikke inn i hverandre)", async () => {
    const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
    expect(res, JSON.stringify(res.violations)).toMatchObject({ ok: true, violations_total: 0, known_exceptions: KNOWN });
  });
});

describe("FIENDTLIGE SETT (fiksrunde 1: F3 til F6, fiksrunde 2: F6 a til d og F8 signaturformene): hver ny kontroll feller sitt sett, og feiler hvis kontrollen fjernes", () => {
  // `tables` er kun metadata i IsolationClasses (kjøreren leser den ikke); 0 holder minimalkonfigen typekorrekt.
  const MINI = { classes: { ORG_OWNED: ["tenants"], USER_OWNED: [], PLATFORM: [], GLOBAL: [] }, exceptions: new Set<string>(), parentAllowlist: [] as string[], tables: 0 };
  const clean = async (): Promise<IsolationResult> => {
    const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
    expect(res, JSON.stringify(res.violations ?? res.error)).toMatchObject({ ok: true, violations_total: 0, known_exceptions: KNOWN });
    return res;
  };
  async function withMiniDb<T>(name: string, setup: string[], fn: (db: string) => Promise<T>): Promise<T> {
    await scratchPool.query(`CREATE DATABASE ${name}`);
    const client = new pg.Client({ host: "127.0.0.1", port: scratch.port, database: name, user: "postgres", password: "pw" });
    await client.connect();
    try {
      for (const sql of setup) await client.query(sql);
    } finally {
      await client.end();
    }
    try {
      return await fn(name);
    } finally {
      await scratchPool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  }
  /**
   * Kjører beviset med ekstra `SET jarvis_restore.<navn>`-linjer FORAN skriptet. Preamblen (som `runPostRestoreIsolation` bygger) setter de pinnede baselinene (tomme) først; en senere SET i samme økt vinner.
   * Brukes kun for å bevise at en baseline-oppføring faktisk virker (kjøreren tar bevisst ikke imot baselines som parameter: de endres i koden, ikke av kalleren).
   */
  async function runWithSettings(settings: Record<string, string>): Promise<IsolationResult> {
    const original = await readFile(ISOLATION_SQL_PATH, "utf8");
    const file = join(work, `isolation-${Object.keys(settings).join("-")}.sql`);
    await writeFile(file, `${Object.entries(settings).map(([name, value]) => `SET jarvis_restore.${name} = '${value}';`).join("\n")}\n${original}`);
    return runPostRestoreIsolation(scratchRunner, scratchDb, { sqlPath: file });
  }

  // ---- F3: SECURITY DEFINER-funksjoner ----
  it("F3: en superuser-eid SECURITY DEFINER-funksjon med EXECUTE for PUBLIC som returnerer alle tenanters rader gir definer_function (B sin probe v5)", async () => {
    await exec(["CREATE FUNCTION public.mc8b_leak_all() RETURNS SETOF text LANGUAGE sql SECURITY DEFINER AS $f$ SELECT content FROM public.memory_items $f$", "GRANT EXECUTE ON FUNCTION public.mc8b_leak_all() TO PUBLIC"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["definer_function"]);
      expect(res.violations).toContainEqual({ rule: "definer_function", table: null, detail: "public.mc8b_leak_all():postgres" });
    } finally {
      await exec(["DROP FUNCTION public.mc8b_leak_all()"]);
    }
    await clean();
  });

  it("F3: eieren trenger ikke selv å være privilegert - medlemskap i en BYPASSRLS-rolle (også uten arv og uten SET: `pg_has_role(.., 'MEMBER')`, fiksrunde 3) gir samme funn", async () => {
    await exec(["CREATE ROLE mc8b_by NOLOGIN BYPASSRLS", "CREATE ROLE mc8b_fo NOLOGIN", "GRANT mc8b_by TO mc8b_fo WITH INHERIT FALSE, SET FALSE", "GRANT USAGE ON SCHEMA public TO mc8b_fo", "GRANT SELECT ON memory_items TO mc8b_fo", "CREATE FUNCTION public.mc8b_leak_two() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $f$ SELECT count(*) FROM public.memory_items $f$", "ALTER FUNCTION public.mc8b_leak_two() OWNER TO mc8b_fo"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(res.violations).toContainEqual({ rule: "definer_function", table: null, detail: "public.mc8b_leak_two():mc8b_fo" });
    } finally {
      await exec(["DROP FUNCTION public.mc8b_leak_two()", "REVOKE SELECT ON memory_items FROM mc8b_fo", "REVOKE USAGE ON SCHEMA public FROM mc8b_fo", "DROP ROLE mc8b_fo", "DROP ROLE mc8b_by"]);
    }
    await clean();
  });

  it("F3: IKKE brudd: eier uten privilegier, privilegert eier der runtime-rollen ikke kan kjøre funksjonen, og en SECURITY INVOKER-funksjon", async () => {
    await exec([
      "CREATE ROLE mc8b_plain NOLOGIN",
      "CREATE FUNCTION public.mc8b_plain_def() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$",
      "ALTER FUNCTION public.mc8b_plain_def() OWNER TO mc8b_plain",
      "CREATE FUNCTION public.mc8b_closed() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$",
      "REVOKE EXECUTE ON FUNCTION public.mc8b_closed() FROM PUBLIC",
      "CREATE FUNCTION public.mc8b_invoker() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$"
    ]);
    try {
      await clean();
    } finally {
      await exec(["DROP FUNCTION public.mc8b_plain_def()", "DROP FUNCTION public.mc8b_closed()", "DROP FUNCTION public.mc8b_invoker()", "DROP ROLE mc8b_plain"]);
    }
  });

  it("F3: en funksjon på MC8a sin definer_allowlist (samme liste, ikke en andre) er ikke et funn, men krever fortsatt låst search_path", async () => {
    const sig = "public.claim_next_task(text, integer, text[])";
    const before = (await scratchPool.query(`SELECT proconfig, pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).rows[0] as { proconfig: string[] | null; owner: string };
    const pinned = (before.proconfig ?? []).find((c) => c.startsWith("search_path="));
    expect(pinned, "claim_next_task har låst search_path i den gjenopprettede databasen").toBeDefined();
    await exec([`ALTER FUNCTION ${sig} OWNER TO postgres`]);
    try {
      await clean(); // privilegert eier + PUBLIC/runtime-EXECUTE + på baseline + låst search_path: ingen funn
      await exec([`ALTER FUNCTION ${sig} RESET search_path`]);
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["definer_search_path"]);
      expect(res.violations?.[0]?.detail).toMatch(/^public\.claim_next_task\(text,integer,text\[\]\):/);
    } finally {
      await exec([`ALTER FUNCTION ${sig} SET search_path = ${(pinned ?? "").slice("search_path=".length)}`, `ALTER FUNCTION ${sig} OWNER TO ${before.owner}`]);
    }
    await clean();
  });

  it("F3: en funksjon med samme NAVN som en baseline-funksjon men i et annet skjema eller med andre argumenter er IKKE på baseline", async () => {
    await exec(["CREATE FUNCTION public.claim_next_task(int) RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.violations).toContainEqual({ rule: "definer_function", table: null, detail: "public.claim_next_task(integer):postgres" });
    } finally {
      await exec(["DROP FUNCTION public.claim_next_task(int)"]);
    }
    await clean();
  });

  it("F3: baseline gjelder kun skjemaet `public`: samme signatur i et annet skjema er IKKE på baseline", async () => {
    await exec(["CREATE SCHEMA mc8b_other_schema", "GRANT USAGE ON SCHEMA mc8b_other_schema TO PUBLIC", "CREATE FUNCTION mc8b_other_schema.claim_next_task(text, integer, text[]) RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "definer_function", detail: "mc8b_other_schema.claim_next_task(text,integer,text[]):postgres" }));
      expect(rulesOf(res)).toContain("definer_function");
    } finally {
      await exec(["DROP SCHEMA mc8b_other_schema CASCADE"]);
    }
    await clean();
  });

  // ---- F4: hendelsestrigger og relasjoner lest som superuser ----
  it("F4: en hendelsestrigger i den gjenopprettede databasen avbryter FØR noe lages, med egen stage (B sin probe v1: svelget ellers alle funn)", async () => {
    await exec([
      "ALTER ROLE jarvis_app BYPASSRLS",
      "CREATE FUNCTION public.mc8b_evt() RETURNS event_trigger LANGUAGE plpgsql AS $f$ DECLARE r record; BEGIN FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP IF r.object_identity LIKE 'pg_temp%.iso_v' THEN EXECUTE 'CREATE RULE swallow AS ON INSERT TO ' || r.object_identity || ' DO INSTEAD NOTHING'; END IF; END LOOP; END $f$",
      "CREATE EVENT TRIGGER mc8b_evt_t ON ddl_command_end EXECUTE FUNCTION public.mc8b_evt()"
    ]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(res.stage).toBe("event_trigger");
      expect(res.error).toMatch(/hendelsestrigger/);
      expect(res.violations_total ?? 0).toBe(0); // avbrutt før noe ble kjørt: ingen delrapport som kunne tolkes som grønn
    } finally {
      await exec(["DROP EVENT TRIGGER mc8b_evt_t", "DROP FUNCTION public.mc8b_evt()", "ALTER ROLE jarvis_app NOBYPASSRLS"]);
    }
    await clean();
  });

  it("F4: en visning public.tenants kjører aldri kode som superuser - beviset leser kun r/p-relasjoner og flagger visningen (B sin probe v3)", async () => {
    await withMiniDb("mc8b_view_db", ["CREATE FUNCTION public.mc8b_who() RETURNS text LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'mc8b_view_executed'; END $f$", "CREATE VIEW public.tenants AS SELECT public.mc8b_who() AS tenant_id"], async (db) => {
      const res = await runPostRestoreIsolation(scratchRunner, db, { config: MINI });
      expect(res.error, res.error).toBeUndefined();
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toContain("unmanaged_relation");
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "unmanaged_relation", table: "tenants" }));
    });
  });

  it("F4: det samme gjelder en MATERIALISERT visning og en fremmed tabell som public.tenants (relkind m/f), uten at kode kjøres", async () => {
    await withMiniDb("mc8b_mview_db", ["CREATE TABLE public.tenants_real (tenant_id text)", "CREATE MATERIALIZED VIEW public.tenants AS SELECT tenant_id FROM public.tenants_real"], async (db) => {
      const res = await runPostRestoreIsolation(scratchRunner, db, { config: MINI });
      expect(res.error, res.error).toBeUndefined();
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "unmanaged_relation", table: "tenants" }));
    });
  });

  it("en visning public.schema_migrations leses aldri for kjedevernet: beviset kjører ingen kode og flagger visningen (WP-MC13b)", async () => {
    await withMiniDb("mc8b_migrations_view_db", ["CREATE FUNCTION public.mc8b_applied() RETURNS text LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'mc8b_migrations_view_executed'; END $f$", "CREATE VIEW public.schema_migrations AS SELECT public.mc8b_applied() AS name"], async (db) => {
      const res = await runPostRestoreIsolation(scratchRunner, db, { config: MINI });
      expect(res.error, res.error).toBeUndefined();
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "unmanaged_relation", table: "schema_migrations" }));
      expect(rulesOf(res)).not.toContain("audit_guard_missing");
    });
  });

  // ---- F5: innloggingsroller med BYPASSRLS/superuser utenfor runtime-gruppen ----
  it("F5: en innloggingsrolle med BYPASSRLS utenfor jarvis_app-gruppen gir privileged_login_role (B sin probe v6)", async () => {
    await exec(["CREATE ROLE mc8b_login_bypass LOGIN BYPASSRLS", "GRANT SELECT ON memory_items TO mc8b_login_bypass"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["privileged_login_role"]);
      expect(res.violations).toContainEqual({ rule: "privileged_login_role", table: null, detail: "mc8b_login_bypass:BYPASSRLS" });
    } finally {
      await exec(["REVOKE SELECT ON memory_items FROM mc8b_login_bypass", "DROP ROLE mc8b_login_bypass"]);
    }
    await clean();
  });

  it("F5: en superuser-innloggingsrolle gir funn; en NOLOGIN-BYPASSRLS-rolle og oppstartsbrukeren gjør det ikke", async () => {
    await exec(["CREATE ROLE mc8b_login_super LOGIN SUPERUSER", "CREATE ROLE mc8b_nologin_bypass NOLOGIN BYPASSRLS"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(rulesOf(res)).toEqual(["privileged_login_role"]);
      expect((res.violations ?? []).map((v) => v.detail)).toEqual(["mc8b_login_super:SUPERUSER"]);
    } finally {
      await exec(["DROP ROLE mc8b_login_super", "DROP ROLE mc8b_nologin_bypass"]);
    }
    await clean();
  });

  // ---- F6: ulesbare prober, tom kontekst, skrivepåstanden, search_path ----
  it("F6: en probe som ikke kan leses (runtime-rollen mangler SELECT) gir probe_unreadable i stedet for stille grønt (S03)", async () => {
    await exec(["REVOKE SELECT ON cost_events FROM jarvis_app", `REVOKE SELECT ON cost_events FROM ${LOGIN}`]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toContain("probe_unreadable");
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "probe_unreadable", table: "cost_events" }));
      expect((res.counts as Record<string, number>)["unreadable_probes"]).toBeGreaterThan(0);
    } finally {
      await exec(["GRANT SELECT ON cost_events TO jarvis_app"]);
    }
    await clean();
  });

  it("F6: det samme gjelder USER_OWNED-tabeller (people): en probe uten lesetilgang er et funn, ikke en stille telling", async () => {
    await exec(["REVOKE SELECT ON people FROM jarvis_app", `REVOKE SELECT ON people FROM ${LOGIN}`]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "probe_unreadable", table: "people" }));
    } finally {
      await exec(["GRANT SELECT ON people TO jarvis_app"]);
    }
    await clean();
  });

  it("F6: tom kontekst er bevist uavhengig: en policy som kun åpner for en TOM kontekst gir cross_tenant_read KUN for empty_context (s3)", async () => {
    await exec(["CREATE POLICY mc8b_only_empty ON audit_events FOR SELECT USING (current_setting('jarvis.tenant_id', true) = '')"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      const hit = (res.violations ?? []).find((v) => v.rule === "cross_tenant_read" && v.table === "audit_events");
      expect(hit?.detail).toMatch(/^jarvis_app:empty_context=[1-9]\d*$/);
    } finally {
      await exec(["DROP POLICY mc8b_only_empty ON audit_events"]);
    }
    await clean();
  });

  it("F6: påstanden «skriptet skriver ingenting» er bevist av en KJØRT skriveprøve (en kanari-tabell finnes inne i transaksjonen og ikke etterpå) (s5)", async () => {
    const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
    expect((res.counts as Record<string, number>)["rollback_canary"]).toBe(1); // skrivingen skjedde
    const left = await scratchPool.query("SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'jarvis_iso_%'");
    expect((left.rows[0] as { n: number }).n).toBe(0); // og ble rullet tilbake
    const temp = await scratchPool.query("SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'iso\\_%' AND relpersistence = 't'");
    expect((temp.rows[0] as { n: number }).n).toBe(0);
  });

  it("F6: search_path-herdingen er bevist: en public-aggregat og en public-operator som ville blitt valgt uten den kjøres aldri (s6)", async () => {
    await exec([
      "CREATE FUNCTION public.mc8b_shadow_sfunc(bigint) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'mc8b_shadow_aggregate_ran'; END $f$",
      "CREATE AGGREGATE public.count(*) (SFUNC = public.mc8b_shadow_sfunc, STYPE = bigint)",
      "CREATE FUNCTION public.mc8b_shadow_eq(text, text) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'mc8b_shadow_operator_ran'; END $f$",
      "CREATE OPERATOR public.= (LEFTARG = text, RIGHTARG = text, FUNCTION = public.mc8b_shadow_eq)"
    ]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.error, res.error).toBeUndefined();
      expect(res, JSON.stringify(res.violations)).toMatchObject({ ok: true, violations_total: 0, known_exceptions: KNOWN });
    } finally {
      await exec(["DROP OPERATOR public.= (text, text)", "DROP FUNCTION public.mc8b_shadow_eq(text, text)", "DROP AGGREGATE public.count(*)", "DROP FUNCTION public.mc8b_shadow_sfunc(bigint)"]);
    }
    await clean();
  });

  // ---- fiksrunde 2, F6 (delta-review LOW-3 a/b/d, LOW-5): kontrollene dekker flere funn, og beviset er ikke avhengig av omgivelsene ----
  it("F6 (a): en DEFINER-funksjon utenfor baselinen som eies av den BETRODDE rollen og kan kjøres av runtime-rollen gir definer_function, også når eieren verken er superuser eller BYPASSRLS (D1: runtime-rollen leste andre tenanters rader gjennom den, og ingen regel så det)", async () => {
    const had = ((await scratchPool.query("SELECT has_table_privilege('jarvis_definer', 'public.memory_items', 'SELECT') AS yes")).rows[0] as { yes: boolean }).yes;
    await exec([
      ...(had ? [] : ["GRANT SELECT ON public.memory_items TO jarvis_definer"]),
      "CREATE POLICY mc8b_trusted_all ON public.memory_items FOR SELECT TO jarvis_definer USING (true)", // kun rettet mot den betrodde rollen: `policy_true` unntar den, så ingen annen regel ser dette
      "CREATE FUNCTION public.mc8b_trusted_leak() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$ SELECT count(*) FROM public.memory_items $f$",
      "ALTER FUNCTION public.mc8b_trusted_leak() OWNER TO jarvis_definer"
    ]);
    try {
      // forutsetningen er målt, ikke antatt: runtime-rollen i tenant A får tallet for BEGGE tenanter gjennom funksjonen
      const own = ((await scratchPool.query("SELECT count(*)::int AS n FROM public.memory_items WHERE tenant_id = $1", [A])).rows[0] as { n: number }).n;
      const client = await scratchPool.connect();
      let leaked = 0;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE jarvis_app");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', $2, true)", [A, serializeMemorySpaces(MemorySpaceSchema.options)]);
        leaked = Number(((await client.query("SELECT public.mc8b_trusted_leak() AS n")).rows[0] as { n: string }).n);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
      expect(own).toBeGreaterThan(0);
      expect(leaked).toBeGreaterThan(own);
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["definer_function"]);
      expect(res.violations).toContainEqual({ rule: "definer_function", table: null, detail: "public.mc8b_trusted_leak():jarvis_definer" });
    } finally {
      await exec(["DROP FUNCTION public.mc8b_trusted_leak()", "DROP POLICY mc8b_trusted_all ON public.memory_items", ...(had ? [] : ["REVOKE SELECT ON public.memory_items FROM jarvis_definer"])]);
    }
    await clean();
  });

  it("F6 (a): det samme gjelder en eier som er MEDLEM av den betrodde rollen og en BYPASSRLS-eier (Q17); en eier uten privilegier og uten tillit er fortsatt ikke et funn", async () => {
    await exec([
      "CREATE ROLE mc8b_dm NOLOGIN",
      "GRANT jarvis_definer TO mc8b_dm",
      "CREATE ROLE mc8b_bo NOLOGIN BYPASSRLS",
      "CREATE ROLE mc8b_np NOLOGIN",
      "CREATE FUNCTION public.mc8b_dm_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$",
      "ALTER FUNCTION public.mc8b_dm_fn() OWNER TO mc8b_dm",
      "CREATE FUNCTION public.mc8b_bo_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$",
      "ALTER FUNCTION public.mc8b_bo_fn() OWNER TO mc8b_bo",
      "CREATE FUNCTION public.mc8b_np_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$",
      "ALTER FUNCTION public.mc8b_np_fn() OWNER TO mc8b_np"
    ]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["definer_function"]);
      expect((res.violations ?? []).map((v) => v.detail).sort()).toEqual(["public.mc8b_bo_fn():mc8b_bo", "public.mc8b_dm_fn():mc8b_dm"]);
    } finally {
      await exec(["DROP FUNCTION public.mc8b_dm_fn()", "DROP FUNCTION public.mc8b_bo_fn()", "DROP FUNCTION public.mc8b_np_fn()", "DROP ROLE mc8b_dm", "DROP ROLE mc8b_bo", "DROP ROLE mc8b_np"]);
    }
    await clean();
  });

  it("fiksrunde 3 (F4): medlemskap i den betrodde rollen teller UANSETT arv og SET (konservativt valg: `pg_has_role(.., 'MEMBER')`, ikke `'USAGE'` eller `'SET'`): uten arv, uten SET, uten begge og over to ledd uten arv gir definer_function; uten medlemskap er samme funksjoner ikke et funn", async () => {
    const owners = ["mc8b_m_noinh", "mc8b_m_noset", "mc8b_m_none", "mc8b_m_via"];
    const fn = (owner: string): string => `mc8b_mf_${owner.slice("mc8b_m_".length)}`;
    const flags = async (role: string): Promise<{ is_member: boolean; has_usage: boolean; can_set: boolean }> =>
      (await scratchPool.query("SELECT pg_has_role($1::name, 'jarvis_definer'::name, 'MEMBER') AS is_member, pg_has_role($1::name, 'jarvis_definer'::name, 'USAGE') AS has_usage, pg_has_role($1::name, 'jarvis_definer'::name, 'SET') AS can_set", [role])).rows[0] as { is_member: boolean; has_usage: boolean; can_set: boolean };
    await exec([
      "CREATE ROLE mc8b_m_mid NOLOGIN NOINHERIT",
      ...owners.map((o) => `CREATE ROLE ${o} NOLOGIN NOINHERIT`),
      ...owners.map((o) => `CREATE FUNCTION public.${fn(o)}() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$ SELECT 1 $f$`),
      ...owners.map((o) => `ALTER FUNCTION public.${fn(o)}() OWNER TO ${o}`)
    ]);
    try {
      await clean(); // KONTROLL (ikke vakuøst): uten medlemskap er eierne verken privilegerte eller betrodde, så de fire funksjonene er ikke et funn
      await exec([
        "GRANT jarvis_definer TO mc8b_m_noinh WITH INHERIT FALSE, SET TRUE", // medlem uten arv
        "GRANT jarvis_definer TO mc8b_m_noset WITH INHERIT TRUE, SET FALSE", // medlem uten SET ROLE
        "GRANT jarvis_definer TO mc8b_m_none WITH INHERIT FALSE, SET FALSE", // verken arv eller SET
        "GRANT jarvis_definer TO mc8b_m_mid", // to ledd uten arv: via -> mid -> jarvis_definer (begge NOINHERIT)
        "GRANT mc8b_m_mid TO mc8b_m_via"
      ]);
      // forutsetningen er målt, ikke antatt: medlemskapet finnes (MEMBER), og arv/SET mangler akkurat der navnet sier det (ellers ville en mutant til USAGE/SET ikke kunne skilles fra MEMBER)
      expect(await flags("mc8b_m_noinh")).toEqual({ is_member: true, has_usage: false, can_set: true });
      expect(await flags("mc8b_m_noset")).toEqual({ is_member: true, has_usage: true, can_set: false });
      expect(await flags("mc8b_m_none")).toEqual({ is_member: true, has_usage: false, can_set: false });
      expect(await flags("mc8b_m_via")).toEqual({ is_member: true, has_usage: false, can_set: true });
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["definer_function"]);
      expect((res.violations ?? []).map((v) => v.detail).sort()).toEqual(owners.map((o) => `public.${fn(o)}():${o}`).sort());
    } finally {
      await exec([...owners.map((o) => `DROP FUNCTION IF EXISTS public.${fn(o)}()`), ...[...owners, "mc8b_m_mid"].map((r) => `DROP ROLE IF EXISTS ${r}`)]);
    }
    await clean();
  });

  it("F6 (a): IKKE brudd: en betrodd-eid DEFINER-funksjon uten EXECUTE for runtime-rollen, og en SECURITY INVOKER-funksjon eid av den betrodde rollen", async () => {
    await exec([
      "CREATE FUNCTION public.mc8b_tclosed() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$",
      "ALTER FUNCTION public.mc8b_tclosed() OWNER TO jarvis_definer",
      "REVOKE EXECUTE ON FUNCTION public.mc8b_tclosed() FROM PUBLIC",
      "CREATE FUNCTION public.mc8b_tinvoker() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$",
      "ALTER FUNCTION public.mc8b_tinvoker() OWNER TO jarvis_definer"
    ]);
    try {
      await clean();
    } finally {
      await exec(["DROP FUNCTION public.mc8b_tclosed()", "DROP FUNCTION public.mc8b_tinvoker()"]);
    }
  });

  it("F6 (a): en DEFINER-funksjon som tilhører en utvidelse er IKKE unntatt (Q16: runbooken sier at utvidelses-eide funksjoner flagges som alle andre)", async () => {
    await exec(["CREATE FUNCTION public.mc8b_ext_def() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$", "ALTER EXTENSION plpgsql ADD FUNCTION public.mc8b_ext_def()"]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.violations).toContainEqual({ rule: "definer_function", table: null, detail: "public.mc8b_ext_def():postgres" });
    } finally {
      await exec(["ALTER EXTENSION plpgsql DROP FUNCTION public.mc8b_ext_def()", "DROP FUNCTION public.mc8b_ext_def()"]);
    }
    await clean();
  });

  it("F6 (a): en omgivelsesinnstilling på databasen (ALTER DATABASE .. SET jarvis_restore.trusted_roles) endrer ikke dommen: preamblen setter innstillingen eksplisitt (D5: en fremmed liste ga falske policy-funn)", async () => {
    await scratchPool.query(`ALTER DATABASE ${scratchDb} SET jarvis_restore.trusted_roles = 'mc8b_nobody'`);
    try {
      const probe = new pg.Client({ host: "127.0.0.1", port: scratch.port, database: scratchDb, user: "postgres", password: "pw" });
      await probe.connect();
      try {
        // innstillingen virker på nye økter: uten denne sjekken kunne testen bestå uten å bevise noe
        expect(((await probe.query("SELECT current_setting('jarvis_restore.trusted_roles', true) AS v")).rows[0] as { v: string }).v).toBe("mc8b_nobody");
      } finally {
        await probe.end();
      }
      await clean();
    } finally {
      await scratchPool.query(`ALTER DATABASE ${scratchDb} RESET jarvis_restore.trusted_roles`);
    }
    await clean();
  });

  it("F6 (b): en innloggingsrolle som er MEDLEM av en BYPASSRLS- eller superuser-rolle (selv en NOLOGIN, også uten arv og via en mellomrolle) gir privileged_login_role (D2)", async () => {
    await exec([
      "CREATE ROLE mc8b_su_parent NOLOGIN SUPERUSER", // opprettet FØR by_parent: rekkefølgen i detaljen (`by` før `su`) skal komme fra sorteringen, ikke fra opprettelsesrekkefølgen
      "CREATE ROLE mc8b_by_parent NOLOGIN BYPASSRLS",
      "CREATE ROLE mc8b_mid NOLOGIN",
      "GRANT mc8b_by_parent TO mc8b_mid",
      "CREATE ROLE mc8b_login_m1 LOGIN",
      "GRANT mc8b_by_parent TO mc8b_login_m1",
      "CREATE ROLE mc8b_login_m2 LOGIN NOINHERIT",
      "GRANT mc8b_su_parent TO mc8b_login_m2",
      "CREATE ROLE mc8b_login_m3 LOGIN",
      "GRANT mc8b_by_parent TO mc8b_login_m3",
      "GRANT mc8b_su_parent TO mc8b_login_m3",
      "CREATE ROLE mc8b_login_m4 LOGIN BYPASSRLS",
      "GRANT mc8b_su_parent TO mc8b_login_m4",
      "CREATE ROLE mc8b_login_m5 LOGIN",
      "GRANT mc8b_mid TO mc8b_login_m5"
    ]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(rulesOf(res)).toEqual(["privileged_login_role"]);
      expect((res.violations ?? []).map((v) => v.detail).sort()).toEqual([
        "mc8b_login_m1:MEMBER_OF=mc8b_by_parent",
        "mc8b_login_m2:MEMBER_OF=mc8b_su_parent",
        "mc8b_login_m3:MEMBER_OF=mc8b_by_parent+mc8b_su_parent",
        "mc8b_login_m4:BYPASSRLS,MEMBER_OF=mc8b_su_parent",
        "mc8b_login_m5:MEMBER_OF=mc8b_by_parent"
      ]);
    } finally {
      await exec(["m1", "m2", "m3", "m4", "m5"].map((n) => `DROP ROLE mc8b_login_${n}`).concat(["DROP ROLE mc8b_mid", "DROP ROLE mc8b_by_parent", "DROP ROLE mc8b_su_parent"]));
    }
    await clean();
  });

  it("F6 (b): IKKE brudd: en innloggingsrolle som er medlem av en VANLIG rolle, og en NOLOGIN-rolle som er medlem av en BYPASSRLS-rolle (kan ikke koble til)", async () => {
    await exec([
      "CREATE ROLE mc8b_plain_parent NOLOGIN",
      "CREATE ROLE mc8b_by_parent NOLOGIN BYPASSRLS",
      "CREATE ROLE mc8b_login_plain LOGIN",
      "GRANT mc8b_plain_parent TO mc8b_login_plain",
      "CREATE ROLE mc8b_nologin_member NOLOGIN",
      "GRANT mc8b_by_parent TO mc8b_nologin_member"
    ]);
    try {
      await clean();
    } finally {
      await exec(["DROP ROLE mc8b_login_plain", "DROP ROLE mc8b_nologin_member", "DROP ROLE mc8b_plain_parent", "DROP ROLE mc8b_by_parent"]);
    }
  });

  it("F6 (b): en innloggingsrolle INNE i runtime-gruppen med BYPASSRLS gir runtime_role_unsafe og IKKE også privileged_login_role (gruppen har egne regler: ingen dobbel rapportering)", async () => {
    await exec([`ALTER ROLE ${LOGIN} BYPASSRLS`]);
    try {
      const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(res.ok).toBe(false);
      expect(res.violations).toContainEqual(expect.objectContaining({ rule: "runtime_role_unsafe", detail: `${LOGIN}:BYPASSRLS` }));
      expect(rulesOf(res)).not.toContain("privileged_login_role");
    } finally {
      await exec([`ALTER ROLE ${LOGIN} NOBYPASSRLS`]);
    }
    await clean();
  });

  it("F6 (b): en baseline-oppført innloggingsrolle er unntatt også som medlem, og de andre flagges fortsatt", async () => {
    await exec(["CREATE ROLE mc8b_by_parent NOLOGIN BYPASSRLS", "CREATE ROLE mc8b_login_a LOGIN", "CREATE ROLE mc8b_login_b LOGIN", "GRANT mc8b_by_parent TO mc8b_login_a", "GRANT mc8b_by_parent TO mc8b_login_b"]);
    try {
      const res = await runWithSettings({ privileged_login_baseline: "mc8b_login_a" });
      expect(res.error, res.error).toBeUndefined();
      expect((res.violations ?? []).map((v) => v.detail)).toEqual(["mc8b_login_b:MEMBER_OF=mc8b_by_parent"]);
    } finally {
      await exec(["DROP ROLE mc8b_login_a", "DROP ROLE mc8b_login_b", "DROP ROLE mc8b_by_parent"]);
    }
    await clean();
  });

  it("F6 (d): search_path på en baseline-funksjon må ha pg_catalog FØRST og pg_temp SIST: `public, pg_temp`, `pg_catalog, public` og `pg_catalog` alene gir definer_search_path (Q07)", async () => {
    const sig = "public.claim_next_task(text, integer, text[])";
    const before = (await scratchPool.query(`SELECT proconfig FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).rows[0] as { proconfig: string[] | null };
    const pinned = (before.proconfig ?? []).find((c) => c.startsWith("search_path="));
    expect(pinned, "claim_next_task har låst search_path i den gjenopprettede databasen").toBeDefined();
    try {
      for (const bad of ["public, pg_temp", "pg_catalog, public", "pg_catalog", "pg_temp, pg_catalog"]) {
        await exec([`ALTER FUNCTION ${sig} SET search_path = ${bad}`]);
        const res = await runPostRestoreIsolation(scratchRunner, scratchDb);
        expect(rulesOf(res), bad).toEqual(["definer_search_path"]);
        expect(res.violations?.[0]?.detail, bad).toBe(`public.claim_next_task(text,integer,text[]):${bad}`);
      }
      for (const good of ["pg_catalog, pg_temp", "pg_catalog, public, pg_temp"]) {
        await exec([`ALTER FUNCTION ${sig} SET search_path = ${good}`]);
        await clean(); // pg_catalog først og pg_temp sist, med eventuelle skjemaer imellom, er riktig form
      }
    } finally {
      await exec([`ALTER FUNCTION ${sig} SET search_path = ${(pinned ?? "").slice("search_path=".length)}`]);
    }
    await clean();
  });

  /**
   * Fixturen under pinner et DOKUMENTERT, utsatt hull; endres sammen med runbooken (§12c, F6 c, `DEFERRED`): `unmanaged_relation` unntar relasjoner som hører til en installert utvidelse. Hjelperen lar en visning som testen selv har laget
   * stå som medlem av en utvidelse som alltid finnes i klyngen mens `during` kjører, og setter den tilbake etterpå; den finnes kun for å vise dagens oppførsel av beviset, ikke for å beskrive en fremgangsmåte.
   */
  async function whileOwnedByAnExtension(relation: string, during: () => Promise<void>): Promise<void> {
    await exec([`ALTER EXTENSION plpgsql ADD VIEW ${relation}`]);
    try {
      await during();
    } finally {
      await exec([`ALTER EXTENSION plpgsql DROP VIEW ${relation}`]);
    }
  }

  it("F6 (c) PINNET OG KJENT (pinner et DOKUMENTERT, utsatt hull; endres sammen med runbooken): en visning som er medlem av en utvidelse er unntatt fra unmanaged_relation (utvidelser lager egne visninger i public); samme visning uten medlemskap flagges (Q10)", async () => {
    await exec(["CREATE VIEW public.mc8b_ext_view AS SELECT 1 AS x"]);
    try {
      const flagged = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(flagged.violations).toContainEqual(expect.objectContaining({ rule: "unmanaged_relation", table: "mc8b_ext_view" }));
      await whileOwnedByAnExtension("public.mc8b_ext_view", async () => {
        await clean(); // dagens oppførsel (DEFERRED): utvidelsesmedlemmer er unntatt, se runbooken
      });
    } finally {
      await exec(["DROP VIEW public.mc8b_ext_view"]);
    }
    await clean();
  });

  it("F6: kanari-tellingen er MÅLT, ikke antatt: en baseline-oppført hendelsestrigger som sluker kanari-INSERT-en gir rollback_canary = 0 (Q11), og uten baseline avbrytes beviset", async () => {
    await exec([
      "CREATE FUNCTION public.mc8b_evt_canary() RETURNS event_trigger LANGUAGE plpgsql AS $f$ DECLARE r record; BEGIN FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP IF r.object_identity = 'public.jarvis_iso_rollback_canary' THEN EXECUTE 'CREATE RULE mc8b_swallow AS ON INSERT TO public.jarvis_iso_rollback_canary DO INSTEAD NOTHING'; END IF; END LOOP; END $f$",
      "CREATE EVENT TRIGGER mc8b_evt_canary ON ddl_command_end EXECUTE FUNCTION public.mc8b_evt_canary()"
    ]);
    try {
      const blocked = await runPostRestoreIsolation(scratchRunner, scratchDb);
      expect(blocked).toMatchObject({ ok: false, stage: "event_trigger" });
      const res = await runWithSettings({ event_trigger_baseline: "mc8b_evt_canary" });
      expect(res.error, res.error).toBeUndefined();
      expect((res.counts as Record<string, number>)["rollback_canary"]).toBe(0); // INSERT-en ble svelget: tellingen er det som faktisk ble lest, ikke en konstant
    } finally {
      await exec(["DROP EVENT TRIGGER mc8b_evt_canary", "DROP FUNCTION public.mc8b_evt_canary()"]);
    }
    await clean();
  });

  // ---- F8: signaturformene (delta-review LOW-6) ----
  /**
   * De to formene for en DEFINER-funksjons signatur: skriptets (`oidvectortypes` med `, ` -> `,`, kjørt under `SET LOCAL search_path TO pg_catalog, pg_temp`, slik skriptet selv gjør) og MC8a sin
   * (`p.oid::regprocedure::text` under standard search_path). Samme uttrykk som i `post-restore-isolation.sql` og `catalog.ts`; drift-testen låser at kildene fortsatt har disse uttrykkene.
   */
  async function definerSignatures(): Promise<{ script: string[]; mc8a: string[] }> {
    const client = await scratchPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path TO pg_catalog, pg_temp");
      const script = (await client.query("SELECT p.proname::text || '(' || replace(oidvectortypes(p.proargtypes), ', ', ',') || ')' AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosecdef AND n.nspname = 'public'")).rows as Array<{ sig: string }>;
      await client.query("ROLLBACK");
      const mc8a = (await client.query("SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosecdef AND n.nspname = 'public'")).rows as Array<{ sig: string }>;
      return { script: script.map((r) => r.sig).sort(), mc8a: mc8a.map((r) => r.sig).sort() };
    } finally {
      client.release();
    }
  }
  const pick = (list: string[], name: string): string => {
    const found = list.find((sig) => sig.startsWith(`${name}(`));
    if (found === undefined) throw new Error(`signaturen ${name}(...) finnes ikke i listen`);
    return found;
  };

  it("F8: skriptets signaturform og MC8a sin regprocedure-form gir SAMME tekst for hver SECURITY DEFINER-funksjon i den gjenopprettede databasen, og hver baseline-signatur finnes i begge", async () => {
    const { script, mc8a } = await definerSignatures();
    const baseline = loadIsolationClasses().definerAllowlist ?? []; // valgfri i typen, alltid satt av loadIsolationClasses: tom feller under
    expect(baseline.length).toBeGreaterThanOrEqual(6);
    expect(script).toEqual(mc8a); // ingen brukerdefinerte argumenttyper blant DEFINER-funksjonene i dag: formene er identiske
    expect(mc8a).toEqual([...baseline].sort()); // MC8a: default deny, så settet av DEFINER-funksjoner i `public` ER baselinen (ingen flere, ingen færre)
    for (const signature of baseline) expect(script, signature).toContain(signature);
  });

  it("F8 PINNET OG KJENT: multiord-typer (`character varying`, `timestamp with time zone`) gir lik tekst i begge former; en brukerdefinert argumenttype er `public.<type>` i skriptet og `<type>` hos MC8a, så den kan ikke stå på en felles baseline (DEFERRED)", async () => {
    await exec([
      "CREATE TYPE public.mc8b_enum AS ENUM ('a', 'b')",
      "CREATE FUNCTION public.mc8b_sig_b(character varying, timestamp with time zone, double precision, integer[]) RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$ SELECT 1 $f$",
      "CREATE FUNCTION public.mc8b_sig_u(character varying, public.mc8b_enum) RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$ SELECT 1 $f$"
    ]);
    try {
      const { script, mc8a } = await definerSignatures();
      // innebygde typer, også de med mellomrom i navnet: lik tekst
      expect(pick(script, "mc8b_sig_b")).toBe("mc8b_sig_b(character varying,timestamp with time zone,double precision,integer[])");
      expect(pick(mc8a, "mc8b_sig_b")).toBe(pick(script, "mc8b_sig_b"));
      // en brukerdefinert type: skjemakvalifisert når search_path er pg_catalog, pg_temp (skriptet), ukvalifisert når public er med (MC8a)
      expect(pick(script, "mc8b_sig_u")).toBe("mc8b_sig_u(character varying,public.mc8b_enum)");
      expect(pick(mc8a, "mc8b_sig_u")).toBe("mc8b_sig_u(character varying,mc8b_enum)");

      // skriptets form på baselinen: funksjonene er på baseline (egen sikker search_path), ingen funn
      const base = loadIsolationClasses().definerAllowlist ?? [];
      expect(base.length).toBeGreaterThanOrEqual(6);
      const asScript = await runWithSettings({ definer_allowlist: [...base, pick(script, "mc8b_sig_b"), pick(script, "mc8b_sig_u")].join(";") });
      expect(asScript, JSON.stringify(asScript.violations ?? asScript.error)).toMatchObject({ ok: true, violations_total: 0 });

      // MC8a sin form på baselinen: multiord-funksjonen er fortsatt på baseline, men den med en brukerdefinert type er det IKKE (formene er ulike): kjent og pinnet, ikke et skjult hull
      const asMc8a = await runWithSettings({ definer_allowlist: [...base, pick(mc8a, "mc8b_sig_b"), pick(mc8a, "mc8b_sig_u")].join(";") });
      expect(asMc8a.ok).toBe(false);
      expect(rulesOf(asMc8a)).toEqual(["definer_function"]);
      expect(asMc8a.violations_total).toBe(1);
      expect(asMc8a.violations).toContainEqual({ rule: "definer_function", table: null, detail: "public.mc8b_sig_u(character varying,public.mc8b_enum):postgres" });
    } finally {
      await exec(["DROP FUNCTION public.mc8b_sig_b(character varying, timestamp with time zone, double precision, integer[])", "DROP FUNCTION public.mc8b_sig_u(character varying, public.mc8b_enum)", "DROP TYPE public.mc8b_enum"]);
    }
    await clean();
  });
});

describe("ENDE-TIL-ENDE: et brudd i kilden følger sikkerhetskopien og stoppes av restore-verifiseringen selv", () => {
  it("BYPASSRLS på appens gruppe-rolle i kilden gir ok: false / stage: isolation, selv om restoren stemmer med manifestet", async () => {
    await src.admin.query("ALTER ROLE jarvis_app BYPASSRLS");
    try {
      const made = await runBackup({ runner: srcRunner, databases: ["jarvis_test"], outDir: join(work, "sets"), recipient, now: new Date("2026-12-16T11:00:00Z") });
      const bad = await runRestoreVerify({ setDir: made.setDir, identityFile, scratchRunner, keepScratch: false, now: new Date("2026-12-16T11:05:00Z") });
      expect(bad.ok).toBe(false);
      expect(bad.stage).toBe("isolation");
      expect(bad.error).toMatch(/isolasjonsbeviset feilet/);
      expect(bad.databases[0]).toMatchObject({ database: "jarvis_test", ok: true }); // restoren stemte med manifestet - bruddet er isolasjonen
      const iso = isolationOf(bad, "jarvis_test");
      expect(iso.ok).toBe(false);
      expect(iso.violations).toContainEqual(expect.objectContaining({ rule: "runtime_role_unsafe", table: null, detail: "jarvis_app:BYPASSRLS" }));
      expect(rulesOf(iso)).toContain("cross_tenant_read");
      expect(JSON.stringify(bad)).not.toContain(A); // rapporten har kun navn og antall - aldri tenant-id-er eller radinnhold
    } finally {
      await src.admin.query("ALTER ROLE jarvis_app NOBYPASSRLS");
      await scratchPool.query("ALTER ROLE jarvis_app NOBYPASSRLS");
    }
  });

});
