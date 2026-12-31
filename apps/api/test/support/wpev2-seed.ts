import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOutcomeObservation } from "../../../../modules/outcome-ledger/test/support/raw.ts";

/**
 * WP-EV2 (HF2 EV-2): felles testgrunnlag for de utvidede tjenestemålene. ALLE kilder (gamle og nye) får rader med FASTE tidspunkter relativt til `NOW` (injisert klokke, aldri databasens `now()` mot faste datoer), også rader som
 * IKKE skal telle (annen tenant, health/guest, utenfor vinduet, blindsammenligning, erstattet observasjon). Databasen er UTF8 (som i drift), ellers kan verken U+FFFD eller kontrolltegn prøves ærlig.
 * Alle verdier er nøytrale testdata (ingen personnavn).
 */
export const NOW = new Date("2026-12-20T12:02:00.000Z");
export const T = "ev2x-tenant-a";
export const T2 = "ev2x-tenant-b";
export const PERSON = "ev2x-person";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

export interface SloDb {
  admin: pg.Pool;
  app: pg.Pool;
  port: number;
  stop(): Promise<void>;
}

export async function startSloDb(role = "jarvis_ev2x"): Promise<SloDb> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev2x-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false, initdbFlags: ["--encoding=UTF8", "--locale=C"] }));
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  const admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${role}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','EV2X','person'), ('${T2}','EV2X-2','person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Person');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${PERSON}','${T}');
  `);
  const app = createPool({ ...base, user: role, password: "pw2" });
  app.on("error", () => undefined);
  return {
    admin,
    app,
    port: leased.port,
    stop: async () => {
      await app.end();
      await admin.end();
      await leased.stop();
    }
  };
}

/** Rå innsetting uten triggere og fremmednøkler (CHECK-vaktene gjelder fortsatt): bare slik kan historiske tidspunkter settes i tabellene som stempler `recorded_at` fra DB-klokka. */
export async function replica<R>(admin: pg.Pool, fn: (client: pg.PoolClient) => Promise<R>): Promise<R> {
  const client = await admin.connect();
  try {
    await client.query("SET session_replication_role = 'replica'");
    return await fn(client);
  } finally {
    await client.query("SET session_replication_role = 'origin'");
    client.release();
  }
}

export interface SeedOptions {
  /** Utelat én kilde (mutant-/kant-tester). */
  skip?: ReadonlyArray<"cost" | "tools" | "workers" | "memory" | "sync" | "eval" | "outcomes">;
}

export async function seedAllSources(admin: pg.Pool, options: SeedOptions = {}): Promise<void> {
  const skip = new Set(options.skip ?? []);
  await replica(admin, async (c) => {
    if (!skip.has("cost")) await seedCost(c);
    if (!skip.has("tools")) await seedTools(c);
    if (!skip.has("workers")) await seedWorkers(c);
    if (!skip.has("memory")) await seedMemory(c);
    if (!skip.has("sync")) await seedSync(c);
    if (!skip.has("eval")) await seedEval(c);
    if (!skip.has("outcomes")) await seedOutcomes(c);
  });
}

export async function insertCost(c: pg.ClientBase, row: { tenant?: string; at: string; purpose: string; success?: boolean; amount_ore?: number; task_id?: string | null; latency_ms?: number | null; ttft_ms?: number | null }): Promise<void> {
  await c.query(
    `INSERT INTO cost_events (at, tenant_id, task_id, kind, amount_ore, purpose, success, latency_ms, ttft_ms) VALUES ($1,$2,$3,'model',$4,$5,$6,$7,$8)`,
    [row.at, row.tenant ?? T, row.task_id ?? null, row.amount_ore ?? 0, row.purpose, row.success ?? true, row.latency_ms ?? null, row.ttft_ms ?? null]
  );
}

/** CHAT: basis 40 kall (100 %, 10 øre), siste døgn 20 kall (60 %, 30 øre) -> fall i suksess OG kostnadsdrift. EXTRACT: 12 kall, 9 ok (75 %). Annen tenant: 50 feilede EXTRACT (skal aldri telle). */
async function seedCost(c: pg.ClientBase): Promise<void> {
  for (let i = 0; i < 40; i++) await insertCost(c, { at: ago(DAY + (i + 1) * 2 * HOUR), purpose: "CHAT", amount_ore: 10, latency_ms: 8000, ttft_ms: 3000 });
  for (let i = 0; i < 20; i++) await insertCost(c, { at: ago((i + 1) * 0.5 * HOUR), purpose: "CHAT", success: i < 12, amount_ore: 30, latency_ms: 8000, ttft_ms: 3000 });
  for (let i = 0; i < 12; i++) await insertCost(c, { at: ago((i + 1) * HOUR), purpose: "EXTRACT", success: i < 9, latency_ms: 2000 });
  for (let i = 0; i < 50; i++) await insertCost(c, { tenant: T2, at: ago((i + 1) * 0.25 * HOUR), purpose: "EXTRACT", success: false });
}

export async function insertTool(c: pg.ClientBase, row: { tenant?: string; tool_id: string; status: string; at: string; key: string }): Promise<void> {
  await c.query(`INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at) VALUES ($1,$2,$3,'act',$4,$5)`, [row.tenant ?? T, row.key, row.tool_id, row.status, row.at]);
}

/** calendar 8/8 (siste døgn), github 3/6 (to døgn siden), finance_stripe 1/6 (svakest), annen tenant og rader eldre enn 7 døgn (skal ikke telle). Kun leverandørverktøy: interne verktøy teller ikke i integrasjonsmålet. */
async function seedTools(c: pg.ClientBase): Promise<void> {
  let n = 0;
  const add = async (tool_id: string, status: string, at: string, tenant?: string) => insertTool(c, { tool_id, status, at, key: `k-${(n += 1)}`, ...(tenant ? { tenant } : {}) });
  for (let i = 0; i < 8; i++) await add("calendar", "succeeded", ago((i + 1) * HOUR));
  for (let i = 0; i < 3; i++) await add("github", "succeeded", ago(2 * DAY + i * HOUR));
  for (let i = 0; i < 3; i++) await add("github", "failed", ago(2 * DAY + (i + 4) * HOUR));
  await add("finance_stripe", "succeeded", ago(3 * DAY));
  for (let i = 0; i < 5; i++) await add("finance_stripe", "failed", ago(3 * DAY + (i + 1) * HOUR));
  for (let i = 0; i < 10; i++) await add("email", "failed", ago((i + 1) * HOUR), T2);
  for (let i = 0; i < 10; i++) await add("drive", "failed", ago(10 * DAY + i * HOUR));
}

export const BUCKET = 300_000;
export async function insertBeatBucket(c: pg.ClientBase, tenant: string, role: string, bucketStartMs: number): Promise<void> {
  await c.query(`INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ($1,'beat',$2,$3,1) ON CONFLICT DO NOTHING`, [tenant, role, new Date(bucketStartMs).toISOString()]);
}

/** api: alle 288 fullførte 5-min-bøtter; worker: 40 mangler (86 %). Én bøtte to døgn gammel per rolle gjør at målingen dekker hele vinduet. */
async function seedWorkers(c: pg.ClientBase): Promise<void> {
  const current = Math.floor(NOW.getTime() / BUCKET) * BUCKET;
  for (const role of ["api", "worker"]) await insertBeatBucket(c, T, role, current - 2 * DAY);
  for (let i = 1; i <= 288; i++) {
    await insertBeatBucket(c, T, "api", current - i * BUCKET);
    if (i > 40) await insertBeatBucket(c, T, "worker", current - i * BUCKET);
  }
}

export interface MemoryRow {
  id: string;
  tenant?: string;
  space?: string;
  subject?: string;
  content?: string;
  status?: string;
  confidence?: number | string;
  valid_from?: string;
  valid_to?: string | null;
  conflict?: boolean;
  created?: string;
}

export async function insertMemory(c: pg.ClientBase, row: MemoryRow): Promise<void> {
  await c.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, valid_to, trust_level, confidence, status, has_conflict, created_at)
     VALUES ($1,$2,$3,$4,'semantic',$5,$6,'src-ev2x','2020-01-01T00:00:00Z',$7,$8,'trusted',$9,$10,$11,$12)`,
    [row.id, row.tenant ?? T, row.space ?? "business", PERSON, row.subject ?? `s.${row.id}`, row.content ?? `tekst ${row.id}`, row.valid_from ?? "2020-01-02T00:00:00Z", row.valid_to ?? null,
      row.confidence ?? 0.8, row.status ?? "active", row.conflict ?? false, row.created ?? "2020-01-03T00:00:00Z"]
  );
}

const REPLACEMENT = String.fromCodePoint(0xfffd);
const BELL = String.fromCodePoint(7);
const C1 = String.fromCodePoint(0x92);

/**
 * Ti korrupte rader som SKAL telle (tom content, blankt emne, U+FFFD, C0-kontrolltegn, C1-kontrolltegn, valid_to < valid_from, confidence 1.5 / -0.1 / NaN, ett karanteneforslag), pluss rader som IKKE skal telle
 * (linjeskift/tab/CR, æøå, confidence 0 og 1, erstattet rad, health, guest, annen tenant).
 */
export const EXPECTED_CORRUPTED = 10;
async function seedMemory(c: pg.ClientBase): Promise<void> {
  await c.query(`INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-ev2x',$1,'manual','x','trusted')`, [T]);
  await insertMemory(c, { id: "c-empty", content: "" });
  await insertMemory(c, { id: "c-blank-subject", subject: "   \t" });
  await insertMemory(c, { id: "c-replacement", content: `ugyldig ${REPLACEMENT} tegn` });
  await insertMemory(c, { id: "c-control", content: `lyd ${BELL} her` });
  await insertMemory(c, { id: "c-c1", subject: `apostrof ${C1} feil` });
  await insertMemory(c, { id: "c-validity", valid_from: "2020-06-01T00:00:00Z", valid_to: "2020-05-01T00:00:00Z" });
  await insertMemory(c, { id: "c-conf-high", confidence: 1.5 });
  await insertMemory(c, { id: "c-conf-low", confidence: -0.1 });
  await insertMemory(c, { id: "c-conf-nan", confidence: "NaN" });
  await insertMemory(c, { id: "c-quarantined", content: "", status: "quarantined", created: "2020-01-01T00:00:00Z" });
  await insertMemory(c, { id: "ok-lines", content: "linje en\nlinje to\r\n\tmed tabulator, æøå og 🙂" });
  await insertMemory(c, { id: "ok-conf-0", confidence: 0 });
  await insertMemory(c, { id: "ok-conf-1", confidence: 1 });
  await insertMemory(c, { id: "no-superseded", content: "", status: "superseded" });
  await insertMemory(c, { id: "no-invalidated", content: "", status: "invalidated" });
  await insertMemory(c, { id: "no-health", space: "health", content: "" });
  await insertMemory(c, { id: "no-guest", space: "guest", content: "" });
  await insertMemory(c, { id: "no-tenant-b", tenant: T2, content: "" });
  await insertMemory(c, { id: "no-tenant-b-2", tenant: T2, confidence: 2 });
}

export async function insertSync(c: pg.ClientBase, row: { tenant?: string; space?: string; type?: string; instance: string; kind?: string; key?: string; watermark?: string | null; full?: string | null; invalidated?: string | null }): Promise<void> {
  await c.query(
    `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, watermark_at, full_listing_at, invalidated_at, invalid_reason, generation)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1)`,
    [row.tenant ?? T, row.space ?? "business", row.type ?? "filesystem", row.instance, row.kind ?? "listing_watermark", row.key ?? "", row.watermark ?? null, row.full ?? null, row.invalidated ?? null, row.invalidated ? "cursor_invalid" : null]
  );
}

/** Fem foreldede kilder (gammel vannmerke, gammel full lesing, ugyldig markør, aldri full lesing, to rader samme kilde) og kilder som IKKE skal telle (fersk, gammelt ingest-sjekkpunkt, health, annen tenant). */
export const EXPECTED_STALE_SOURCES = 5;
async function seedSync(c: pg.ClientBase): Promise<void> {
  const fresh = ago(HOUR);
  await insertSync(c, { instance: "stale-watermark", watermark: ago(100 * HOUR), full: ago(100 * HOUR) });
  await insertSync(c, { instance: "stale-full", type: "drive", watermark: fresh, full: ago(400 * HOUR) });
  await insertSync(c, { instance: "invalid", space: "project", type: "github", watermark: fresh, full: fresh });
  await insertSync(c, { instance: "invalid", space: "project", type: "github", kind: "listing_cursor", watermark: fresh, invalidated: fresh });
  await insertSync(c, { instance: "never-full", watermark: fresh, full: null });
  await insertSync(c, { instance: "both-rows", watermark: ago(200 * HOUR), full: ago(200 * HOUR) });
  await insertSync(c, { instance: "both-rows", kind: "listing_cursor", watermark: ago(200 * HOUR), invalidated: ago(HOUR) });
  await insertSync(c, { instance: "fresh", watermark: fresh, full: fresh });
  await insertSync(c, { instance: "fresh", kind: "ingest_checkpoint", key: "part-1", watermark: ago(900 * HOUR) });
  await insertSync(c, { instance: "health-stale", space: "health", watermark: ago(900 * HOUR), full: ago(900 * HOUR) });
  await insertSync(c, { tenant: T2, instance: "other-tenant", watermark: ago(900 * HOUR), full: ago(900 * HOUR) });
}

const hex32 = (n: number): string => n.toString(16).padStart(32, "0");
export const runId = (n: number): string => `evr_${hex32(n)}`;

export async function insertEvalRun(c: pg.ClientBase, row: { n: number; tenant?: string; space?: string; suite: string; status?: string; finished: string; model?: string; digest?: string; scores: ReadonlyArray<number | "needs_human" | "error" | "skipped"> }): Promise<void> {
  const tenant = row.tenant ?? T;
  const space = row.space ?? "business";
  await c.query(
    `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, members, status, actor_person_id, session_id, source, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,1,$6,'model','testprovider',$7,'local',false,256,'[]'::jsonb,$8,$9,'session-1','owner_tool',$10,$10)`,
    [tenant, space, runId(row.n), `request-${row.n}-x`, row.suite, row.digest ?? "b".repeat(64), row.model ?? "testmodel", row.status ?? "completed", PERSON, row.finished]
  );
  for (const [i, s] of row.scores.entries()) {
    const status = typeof s === "string" ? s : s >= 0.5 ? "pass" : "fail";
    await c.query(
      `INSERT INTO eval_results (tenant_id, memory_space_id, run_id, task_key, task_version, status, score, latency_ms, input_tokens, output_tokens, cost_ore, cost_basis, actor_person_id, session_id, source, created_at)
       VALUES ($1,$2,$3,$4,1,$5,$6,1,1,1,0,'none',$7,'session-1','owner_tool',$8)`,
      [tenant, space, runId(row.n), `t-${i}`, status, typeof s === "number" ? s : null, PERSON, row.finished]
    );
  }
}

export async function insertEvalComparison(c: pg.ClientBase, row: { n: number; current: number; candidate: number; judged: boolean }): Promise<void> {
  await c.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, judged_by, judged_at, actor_person_id, session_id, source)
     VALUES ($1,'business',$2,$3,$4,'owner',$5,'[{"task_key":"t-0","task_version":1}]'::jsonb,$6,$7,$8,$9,$10,'session-1','owner_tool')`,
    [T, `evc_${hex32(row.n)}`, runId(row.current), runId(row.candidate), "c".repeat(32), row.judged ? "[]" : null, row.judged ? "pass" : null, row.judged ? PERSON : null, row.judged ? ago(DAY) : null, PERSON]
  );
}

const repeat = <V>(v: V, n: number): V[] => Array.from({ length: n }, () => v);

/**
 * Suiten `chat-basics` i business: basis (20 og 10 dager siden) 25 svar à 0,9; siste uke 12 svar à 0,6 pluss 2 `needs_human` og 1 `error`. Kjøringer i en ÅPEN blindsammenligning (0,0), en delvis kjøring (0,0) og en annen
 * tenant (0,0) skal ikke telle; en AVGJORT sammenligning skjuler ikke. Suiten `tiny` har for få svar.
 */
async function seedEval(c: pg.ClientBase): Promise<void> {
  await insertEvalRun(c, { n: 1, suite: "chat-basics", finished: ago(20 * DAY), scores: repeat(0.9, 15) });
  await insertEvalRun(c, { n: 2, suite: "chat-basics", finished: ago(10 * DAY), scores: repeat(0.9, 10) });
  await insertEvalRun(c, { n: 3, suite: "chat-basics", finished: ago(2 * DAY), scores: [...repeat(0.6, 12), "needs_human", "needs_human", "error", "skipped"] });
  await insertEvalRun(c, { n: 4, suite: "chat-basics", finished: ago(2 * DAY), scores: repeat(0.0, 20) });
  await insertEvalRun(c, { n: 5, suite: "chat-basics", finished: ago(12 * DAY), scores: repeat(0.0, 20) });
  await insertEvalRun(c, { n: 6, suite: "chat-basics", status: "partial", finished: ago(DAY), scores: repeat(0.0, 20) });
  await insertEvalRun(c, { n: 7, tenant: T2, suite: "chat-basics", finished: ago(DAY), scores: repeat(0.0, 30) });
  await insertEvalRun(c, { n: 8, suite: "tiny", finished: ago(2 * DAY), scores: repeat(0.1, 3) });
  await insertEvalRun(c, { n: 9, suite: "tiny", finished: ago(12 * DAY), scores: repeat(0.9, 3) });
  // En annen modell og et endret suite-innhold har ingen sammenliknbar basis: de drar aldri ned snittet til grunnlaget.
  await insertEvalRun(c, { n: 10, suite: "chat-basics", model: "othermodel", finished: ago(2 * DAY), scores: repeat(0.0, 20) });
  await insertEvalRun(c, { n: 11, suite: "chat-basics", digest: "d".repeat(64), finished: ago(2 * DAY), scores: repeat(0.0, 20) });
  await insertEvalComparison(c, { n: 1, current: 5, candidate: 4, judged: false });
  await insertEvalComparison(c, { n: 2, current: 2, candidate: 3, judged: true });
}

export async function insertOutcomeCost(c: pg.ClientBase, input: { tenant?: string; space?: string; task_id: string; recorded_at: string; cost_ore?: number | null; state?: string }): Promise<{ decision: string; observation: string }> {
  const tenant = input.tenant ?? T;
  const made = await seedOutcomeObservation(c, { tenant, space: input.space ?? "business", task_id: input.task_id, recorded_at: input.recorded_at, outcome_state: input.state ?? "SUCCESS" });
  if (input.cost_ore !== null) await insertCost(c, { tenant, at: ago(40 * DAY), purpose: "PLAN", task_id: input.task_id, amount_ore: input.cost_ore ?? 1000 });
  return made;
}

/**
 * Business: basis 12 vellykkede à 1000 øre, siste uke 6 à 3000 øre (+200 %), pluss 2 uten kostnadsføring, en FAILED (100000 øre), en erstattet SUCCESS og en annen tenant (begge 100000 øre): ingen av dem skal telle.
 * Personal: tre vellykkede (for få).
 */
async function seedOutcomes(c: pg.ClientBase): Promise<void> {
  for (let i = 0; i < 12; i++) await insertOutcomeCost(c, { task_id: `b-${i}`, recorded_at: ago(20 * DAY - i * HOUR), cost_ore: 1000 });
  for (let i = 0; i < 6; i++) await insertOutcomeCost(c, { task_id: `r-${i}`, recorded_at: ago(2 * DAY - i * HOUR), cost_ore: 3000 });
  for (let i = 0; i < 2; i++) await insertOutcomeCost(c, { task_id: `x-${i}`, recorded_at: ago(2 * DAY), cost_ore: null });
  await insertOutcomeCost(c, { task_id: "f-0", recorded_at: ago(2 * DAY), state: "FAILED", cost_ore: 100_000 });
  const first = await insertOutcomeCost(c, { task_id: "s-0", recorded_at: ago(3 * DAY), cost_ore: 100_000 });
  await seedOutcomeObservation(c, { tenant: T, space: "business", task_id: "s-0", recorded_at: ago(DAY), outcome_state: "FAILED", supersedes: first });
  for (let i = 0; i < 20; i++) await insertOutcomeCost(c, { tenant: T2, task_id: `t2-${i}`, recorded_at: ago(2 * DAY), cost_ore: 100_000 });
  for (let i = 0; i < 3; i++) await insertOutcomeCost(c, { space: "personal", task_id: `p-${i}`, recorded_at: ago(2 * DAY), cost_ore: 500 });
}
