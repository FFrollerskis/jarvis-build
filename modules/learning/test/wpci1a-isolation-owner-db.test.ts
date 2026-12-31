import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  experienceIdFor, experienceStats, forgetExperience, getExperience, keyDigest, listExperiences, parseListFilter, purgeExpiredExperiences, retentionWindows, runExperienceProjection,
  type ListFilter, type ProjectionReport
} from "../src/index.ts";
import { setMark, writeExperience, type ExperienceRow } from "../src/store.ts";
import {
  appendCorrection, dumpCiRows, freshTenant, insertExpiredDelta, insertSignal, insertSituation, insertTask, insertToolExecution, startCiDb, testPorts, type CiDb
} from "./support/ci-db.ts";

/**
 * WP-CI1a APPC-04: tenant-isolasjon i BEGGE lag. RLS (FORCE, runtime-rollen) mot rå SQL som omgår tjenesten, og tjenestelaget (eierinnsynet) mot en annen tenants id-er. Pluss minneområde-avgrensningen,
 * kolonnerettighetene, eierens «glem dette / ikke lær av det» og oppbevaringsoppryddingen.
 */
let db: CiDb;
const windows = retentionWindows();
const TABLES = ["ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks"] as const;

interface Seeded { tenant: string; person: string; toolExperience: string; signalExperience: string; key: string; laterSignal: string }
let a: Seeded;
let b: Seeded;

const project = (tenant: string): Promise<ProjectionReport> => runExperienceProjection({ pool: db.app, tenantId: tenant, ports: testPorts(), windows });

/** Erfaringer fra alle kildene, én unnlatelse og én korreksjon som peker på verktøyerfaringen. */
async function seed(): Promise<Seeded> {
  const { tenant, person } = await freshTenant(db.admin);
  const taskId = await insertTask(db.admin, { tenant, person });
  const key = await insertToolExecution(db.admin, { tenant, person, taskId });
  const situation = await insertSituation(db.admin, { tenant });
  const first = await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "ignore", recordedDaysAgo: 3 });
  const laterSignal = await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "escalate", priority: "high", recordedDaysAgo: 1 });
  await project(tenant);
  const toolExperience = experienceIdFor(tenant, "tool_executions", key);
  await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "experience", id: toolExperience }, sessionId: `s-${randomUUID()}` });
  await project(tenant);
  return { tenant, person, toolExperience, signalExperience: experienceIdFor(tenant, "situation_signal_log", first), key, laterSignal };
}

beforeAll(async () => {
  db = await startCiDb("ci1aiso");
  a = await seed();
  b = await seed();
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

/** Kjører i en app-rolle-transaksjon med valgt kontekst og RULLER ALLTID tilbake. */
async function asApp<T>(tenant: string | null, spaces: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.app.connect();
  try {
    await client.query("BEGIN");
    if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    if (spaces !== null) await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** En pool som holder transaksjonen igjen rett før den første setningen som treffer `pattern`, til `release()` kalles. */
function holdBefore(pool: pg.Pool, pattern: RegExp): { pool: pg.Pool; held: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  let reached = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = new Promise<void>((resolve) => { reached = resolve; });
  let stopped = false;
  const wrapped = {
    connect: async () => {
      const client = await pool.connect();
      const run = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      return {
        query: async (...args: unknown[]) => {
          if (!stopped && typeof args[0] === "string" && pattern.test(args[0])) {
            stopped = true;
            reached();
            await gate;
          }
          return run(...args);
        },
        release: () => client.release()
      };
    }
  };
  return { pool: wrapped as unknown as pg.Pool, held, release };
}

const ALL = "personal,business,project,home,shared,health,guest";
const count = async (c: pg.PoolClient, table: string, where = "true", values: unknown[] = []): Promise<number> =>
  Number(((await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, values)).rows[0] as { n: number }).n);

describe("APPC-04: RLS avviser en annen tenant, også for rå SQL fra runtime-rollen", () => {
  it("B ser ingen av As rader (og omvendt); uten tenant-kontekst ser ingen noe", async () => {
    for (const table of TABLES) {
      expect(await asApp(a.tenant, ALL, (c) => count(c, table)), `${table} A`).toBeGreaterThan(0);
      expect(await asApp(b.tenant, ALL, (c) => count(c, table, "tenant_id = $1", [a.tenant])), `${table} B->A`).toBe(0);
      expect(await asApp(null, ALL, (c) => count(c, table)), `${table} uten tenant`).toBe(0);
    }
  });

  it("B kan verken slette, endre eller sette inn rader for A", async () => {
    for (const table of TABLES) {
      expect(await asApp(b.tenant, ALL, async (c) => (await c.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [a.tenant])).rowCount), `${table} delete`).toBe(0);
    }
    expect(await asApp(b.tenant, ALL, async (c) => (await c.query("UPDATE ci_experiences SET outcome_observed_at = now() WHERE tenant_id = $1", [a.tenant])).rowCount)).toBe(0);
    expect(await asApp(b.tenant, ALL, async (c) => (await c.query("UPDATE ci_capture_marks SET disposition = 'suppressed' WHERE tenant_id = $1", [a.tenant])).rowCount)).toBe(0);
    await expect(
      asApp(b.tenant, ALL, (c) => c.query("INSERT INTO ci_capture_marks (tenant_id, source_id, source_digest, disposition, source_state, anchor_at) VALUES ($1, 'tasks', $2, 'captured', 'x', now())", [a.tenant, keyDigest("x")]))
    ).rejects.toThrow(/row-level security/);
    await expect(
      asApp(b.tenant, ALL, (c) =>
        c.query(
          `INSERT INTO ci_experiences (tenant_id, experience_id, memory_space_id, source_id, source_digest, source_ref, experience_type, task_family, family_reason, learning_eligible, learning_blocks, outcome_status,
             outcome_basis, outcome_observed_at, occurred_at, observed_at, retain_until)
           VALUES ($1, $2, 'business', 'tasks', $3, 'r', 'task_outcome', 'UNKNOWN', 'no_rule', false, '{facts_missing}', 'UNKNOWN', 'no_evidence', now(), now(), now(), now() + interval '1 day')`,
          [a.tenant, `exp_${"0".repeat(32)}`, keyDigest("y")]
        )
      )
    ).rejects.toThrow(/row-level security/);
  });

  it("en unnlatelse kan ikke pekes på en annen tenants erfaring (sammensatt fremmednøkkel og trigger)", async () => {
    await expect(
      db.admin.query(
        `INSERT INTO ci_missed_opportunities (tenant_id, opportunity_id, memory_space_id, experience_id, person_id, situation_digest, hindsight_boundary, decision_stage, decision_priority, decision_notified,
           why_no_action, later_signal_digest, later_stage, later_priority, later_observed_at, severity, retain_until)
         SELECT $1, $2, memory_space_id, experience_id, person_id, situation_digest, observed_at, 'ignore', 'normal', false, 'engine_stage_ignore', $3, 'escalate', 'high', now(), 'high', retain_until
           FROM ci_experiences WHERE tenant_id = $4 AND experience_id = $5`,
        [b.tenant, `mop_${"1".repeat(32)}`, keyDigest("z"), a.tenant, a.signalExperience]
      )
    ).rejects.toThrow(/ci_missed_without_experience/);
  });

  it("minneområdet avgrenser: uten riktig område ser runtime-rollen ikke raden, og helse/gjesterom kan aldri lagres", async () => {
    // Verktøyerfaringen ligger i 'business', situasjonserfaringene i 'home'.
    expect(await asApp(a.tenant, "personal", (c) => count(c, "ci_experiences", "experience_id = $1", [a.toolExperience]))).toBe(0);
    expect(await asApp(a.tenant, "home", (c) => count(c, "ci_experiences", "experience_id = $1", [a.signalExperience]))).toBe(1);
    expect(await asApp(a.tenant, "business", (c) => count(c, "ci_experiences", "experience_id = $1", [a.signalExperience]))).toBe(0);
    expect(await asApp(a.tenant, null, (c) => count(c, "ci_experiences"))).toBe(0);
    for (const space of ["health", "guest"]) {
      await expect(
        db.admin.query(
          `INSERT INTO ci_experiences (tenant_id, experience_id, memory_space_id, source_id, source_digest, source_ref, experience_type, task_family, family_reason, learning_eligible, learning_blocks, outcome_status,
             outcome_basis, outcome_observed_at, occurred_at, observed_at, retain_until)
           VALUES ($1, $2, $3, 'tasks', $4, 'r', 'task_outcome', 'UNKNOWN', 'no_rule', false, '{facts_missing}', 'UNKNOWN', 'no_evidence', now(), now(), now(), now() + interval '1 day')`,
          [a.tenant, `exp_${"2".repeat(32)}`, space, keyDigest(space)]
        )
      ).rejects.toThrow(/check constraint/);
    }
  });

  it("unnlatelser og korreksjoner er avgrenset til minneområdet, ikke bare erfaringene", async () => {
    // Situasjonsunnlatelsen ligger i 'home', korreksjonen i 'personal' (hendelsens konvolutt).
    expect(await asApp(a.tenant, "home", (c) => count(c, "ci_missed_opportunities"))).toBeGreaterThan(0);
    expect(await asApp(a.tenant, "business", (c) => count(c, "ci_missed_opportunities"))).toBe(0);
    expect(await asApp(a.tenant, "personal", (c) => count(c, "ci_session_deltas"))).toBeGreaterThan(0);
    expect(await asApp(a.tenant, "business", (c) => count(c, "ci_session_deltas"))).toBe(0);
  });

  it("trekkene er lukkede i databasen: ukjente nøkler, foreldbare felt, nøstede verdier, lange tegnrekker og tall utenfor området avvises", async () => {
    const insert = (features: unknown): Promise<unknown> =>
      db.admin.query(
        `INSERT INTO ci_experiences (tenant_id, experience_id, memory_space_id, source_id, source_digest, source_ref, experience_type, task_family, family_reason, learning_eligible, learning_blocks, outcome_status,
           outcome_basis, outcome_observed_at, occurred_at, observed_at, retain_until, features)
         VALUES ($1, $2, 'business', 'tasks', $3, 'r', 'task_outcome', 'UNKNOWN', 'no_rule', false, '{facts_missing}', 'UNKNOWN', 'no_evidence', now(), now(), now(), now() + interval '1 day', $4::jsonb)`,
        [a.tenant, `exp_${randomUUID().replaceAll("-", "")}`, keyDigest(randomUUID()), JSON.stringify(features)]
      );
    for (const features of [
      { note: "x" }, { goal: "x" }, { status: "succeeded" }, { owner_resolved: false }, { task_status: "completed" }, { attempts: 1 },
      { tool_id: { nested: "x" } }, { tool_id: ["x"] }, { tool_id: null }, { tool_id: "to ord" }, { tool_id: "a".repeat(32) }, { notified: -1 }, { notified: 1_000_001 }, ["x"]
    ]) await expect(insert(features), JSON.stringify(features)).rejects.toThrow(/check constraint/);
    await expect(insert({ tool_id: "a".repeat(31), notified: false })).resolves.toBeDefined();
  });

  it("en korreksjonsreferanse er en erfarings-id eller en digest: rå kildenøkler og fritekst kan ikke lagres, heller ikke av admin", async () => {
    const insert = (prior: string, target: string | null): Promise<unknown> =>
      db.admin.query(
        `INSERT INTO ci_session_deltas (tenant_id, delta_id, memory_space_id, event_digest, correction_type, correction_scope, confirmation, prior_ref, target_ref, corrected_at, retain_until)
         VALUES ($1, $2, 'personal', $3, 'correction', 'session', 'confirmed', $4, $5, now(), now() + interval '1 day')`,
        [a.tenant, `sd_${randomUUID().replaceAll("-", "")}`, keyDigest(randomUUID()), prior, target]
      );
    const good = `tool_execution:${keyDigest("nøkkel")}`;
    for (const bad of ["tool_execution:idem-rå-nøkkel", "session:session-ci1a", "det var feil svar", "experience:exp_1", "Task:k_" + "0".repeat(32)]) {
      await expect(insert(bad, null), bad).rejects.toThrow(/check constraint/);
      await expect(insert(good, bad), bad).rejects.toThrow(/check constraint/);
    }
    await expect(insert(good, `experience:exp_${"a".repeat(32)}`)).resolves.toBeDefined();
  });

  it("databasen nekter å lagre SECRET_RESTRICTED, også når admin skriver direkte", async () => {
    await expect(
      db.admin.query(
        `INSERT INTO ci_experiences (tenant_id, experience_id, memory_space_id, source_id, source_digest, source_ref, experience_type, task_family, family_reason, data_sensitivity, learning_eligible, learning_blocks,
           outcome_status, outcome_basis, outcome_observed_at, occurred_at, observed_at, retain_until)
         VALUES ($1, $2, 'business', 'tasks', $3, 'r', 'task_outcome', 'UNKNOWN', 'no_rule', 'SECRET_RESTRICTED', false, '{facts_missing}', 'UNKNOWN', 'no_evidence', now(), now(), now(), now() + interval '1 day')`,
        [a.tenant, `exp_${"3".repeat(32)}`, keyDigest("restricted")]
      )
    ).rejects.toThrow(/check constraint/);
  });

  it("runtime-rollen kan bare endre utfallet og merkets tilstand (kolonnerettigheter), aldri trekk, familie, unnlatelser eller korreksjoner", async () => {
    await expect(asApp(a.tenant, ALL, (c) => c.query("UPDATE ci_experiences SET task_family = 'agent.readonly'"))).rejects.toThrow(/permission denied/);
    await expect(asApp(a.tenant, ALL, (c) => c.query("UPDATE ci_experiences SET features = '{}'::jsonb"))).rejects.toThrow(/permission denied/);
    await expect(asApp(a.tenant, ALL, (c) => c.query("UPDATE ci_missed_opportunities SET severity = 'normal'"))).rejects.toThrow(/permission denied/);
    await expect(asApp(a.tenant, ALL, (c) => c.query("UPDATE ci_session_deltas SET confirmation = 'rejected'"))).rejects.toThrow(/permission denied/);
    await expect(asApp(a.tenant, ALL, (c) => c.query("TRUNCATE ci_experiences"))).rejects.toThrow(/permission denied/);
    // Heller ikke admin kan skrive om en unnlatelse eller en korreksjon (trigger).
    await expect(db.admin.query("UPDATE ci_missed_opportunities SET severity = 'normal'")).rejects.toThrow("ci_row_immutable");
    await expect(db.admin.query("UPDATE ci_session_deltas SET confirmation = 'rejected'")).rejects.toThrow("ci_row_immutable");
  });
});

describe("APPC-04: tjenestelaget (eierinnsynet) holder seg i egen tenant", () => {
  it("liste, hent, statistikk og glem med en annen tenants id-er gir ingenting og endrer ingenting", async () => {
    const own = await listExperiences(db.app, b.tenant, {});
    expect(own.length).toBeGreaterThan(0);
    expect(own.some((r) => r["experience_id"] === a.toolExperience)).toBe(false);
    expect(await getExperience(db.app, b.tenant, a.toolExperience)).toBeUndefined();
    expect(await getExperience(db.app, a.tenant, a.toolExperience)).toBeDefined();
    const before = await dumpCiRows(db.admin);
    expect(await forgetExperience({ pool: db.app, tenantId: b.tenant, ports: testPorts() }, a.toolExperience, b.person)).toEqual({ forgotten: false, missed_removed: 0, corrections_removed: 0 });
    expect(await dumpCiRows(db.admin)).toBe(before);
    const stats = await experienceStats(db.app, b.tenant);
    expect(stats.experiences.reduce((n, r) => n + r.n, 0)).toBe(own.length);
    // Et sidebytte-anker fra en annen tenant gir ingen rader (aldri et lekkasjespor).
    expect(await listExperiences(db.app, b.tenant, { before: a.toolExperience })).toHaveLength(0);
  });
});

describe("eierens innsyn", () => {
  it("filtrene er lukkede, sideinndeling er stabil og detaljene viser unnlatelse og korreksjon", async () => {
    const all = await listExperiences(db.app, a.tenant, {});
    expect(all.length).toBeGreaterThanOrEqual(4);
    const times = all.map((r) => (r["occurred_at"] as Date).getTime());
    expect(times).toEqual([...times].sort((x, y) => y - x));
    const page1 = await listExperiences(db.app, a.tenant, { limit: 2 });
    const page2 = await listExperiences(db.app, a.tenant, { limit: 2, before: page1[1]!["experience_id"] as string });
    expect([...page1, ...page2].map((r) => r["experience_id"])).toEqual(all.slice(0, 4).map((r) => r["experience_id"]));
    const filter: ListFilter = { memory_space: "business", task_family: "tool.read", outcome: "SUCCESS" };
    expect((await listExperiences(db.app, a.tenant, filter)).map((r) => r["experience_id"])).toEqual([a.toolExperience]);
    expect(all[0]).not.toHaveProperty("person_id");

    const tool = await getExperience(db.app, a.tenant, a.toolExperience);
    expect(tool?.experience["source_ref"]).toBe(keyDigest(a.key));
    expect(tool?.experience["person_id"]).toBe(a.person);
    expect(tool?.corrections).toHaveLength(1);
    const signal = await getExperience(db.app, a.tenant, a.signalExperience);
    expect(signal?.missed_opportunities).toHaveLength(1);
    expect(signal?.missed_opportunities[0]).toMatchObject({ severity: "high", why_no_action: "engine_stage_ignore" });
    expect(await getExperience(db.app, a.tenant, `exp_${"f".repeat(32)}`)).toBeUndefined();
  });

  it("filtervalideringen avviser ukjente og feiltypede verdier", () => {
    expect(parseListFilter({})).toEqual({ ok: true, filter: {} });
    expect(parseListFilter({ memory_space: "home", task_family: "tool.read", outcome: "UNKNOWN", limit: 100, before: `exp_${"a".repeat(32)}` })).toMatchObject({ ok: true });
    for (const [input, field] of [
      [{ memory_space: "health" }, "memory_space"], [{ memory_space: "x" }, "memory_space"], [{ task_family: "Tool.Read" }, "task_family"], [{ task_family: 1 }, "task_family"],
      [{ outcome: "OK" }, "outcome"], [{ limit: 0 }, "limit"], [{ limit: 101 }, "limit"], [{ limit: 1.5 }, "limit"], [{ limit: "5" }, "limit"], [{ before: "exp_1" }, "before"]
    ] as const) expect(parseListFilter(input), JSON.stringify(input)).toEqual({ ok: false, field });
  });
});

describe("«glem dette / ikke lær av det»", () => {
  it("sletter erfaringen, unnlatelsen og korreksjonen, og samme kilde fanges aldri igjen", async () => {
    const s = await seed();
    const actor = s.person;
    const auditLog: Array<Record<string, unknown>> = [];
    const ports = testPorts({ auditLog });
    const forget = (id: string) => forgetExperience({ pool: db.app, tenantId: s.tenant, ports }, id, actor);

    const result = await forget(s.toolExperience);
    expect(result).toEqual({ forgotten: true, missed_removed: 0, corrections_removed: 1 });
    expect(await getExperience(db.app, s.tenant, s.toolExperience)).toBeUndefined();
    expect((await db.admin.query("SELECT disposition FROM ci_capture_marks WHERE tenant_id = $1 AND source_digest = $2", [s.tenant, keyDigest(s.key)])).rows).toEqual([{ disposition: "suppressed" }]);
    // Kildeøkten har endret tilstand (avklart av eier): den fanges likevel ikke igjen.
    await db.admin.query("UPDATE tool_executions SET executed_at = now() + interval '1 second' WHERE tenant_id = $1 AND idempotency_key = $2", [s.tenant, s.key]);
    expect(await project(s.tenant)).toMatchObject({ captured: 0, upgraded: 0, deltas: 0 });
    expect(await getExperience(db.app, s.tenant, s.toolExperience)).toBeUndefined();

    // Å glemme det SENERE signalet fjerner unnlatelsen det var bevis for, uten å fjerne beslutningen fra da.
    const later = experienceIdFor(s.tenant, "situation_signal_log", s.laterSignal);
    expect(await forget(later)).toEqual({ forgotten: true, missed_removed: 1, corrections_removed: 0 });
    expect(await getExperience(db.app, s.tenant, s.signalExperience)).toMatchObject({ missed_opportunities: [] });
    expect(await project(s.tenant)).toMatchObject({ captured: 0, missed: 0 });
    expect(await forget(later)).toEqual({ forgotten: false, missed_removed: 0, corrections_removed: 0 });

    expect(auditLog.filter((e) => e["type"] === "ci.experience_forgotten")).toHaveLength(2);
    expect(JSON.stringify(auditLog)).not.toContain(s.key);
  });

  it("en korreksjon som ennå ikke er fanget, men peker på det glemte, fanges aldri", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId });
    await project(tenant);
    const id = experienceIdFor(tenant, "tool_executions", key);
    await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "experience", id } });
    await forgetExperience({ pool: db.app, tenantId: tenant, ports: testPorts() }, id, person);
    expect(await project(tenant)).toMatchObject({ deltas: 0 });
    expect((await db.admin.query("SELECT 1 FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows).toHaveLength(0);
  });

  it("en korreksjon som skrives ETTER glemmingen og peker på det glemte, fanges heller aldri", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId });
    await project(tenant);
    const id = experienceIdFor(tenant, "tool_executions", key);
    await forgetExperience({ pool: db.app, tenantId: tenant, ports: testPorts() }, id, person);
    await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "experience", id } });
    expect(await project(tenant)).toMatchObject({ deltas: 0, suppressed: 1 });
    expect((await db.admin.query("SELECT 1 FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows).toHaveLength(0);
  });

  it("«glem» følger begge referansene: en korreksjon med den glemte erfaringen i target_ref fjernes, og en ny fanges aldri", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person, status: "running" });
    const first = await insertToolExecution(db.admin, { tenant, person, taskId });
    const second = await insertToolExecution(db.admin, { tenant, person, taskId });
    await project(tenant);
    const [kept, forgotten] = [first, second].map((key) => experienceIdFor(tenant, "tool_executions", key)) as [string, string];
    await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "experience", id: kept }, targetRef: { kind: "experience", id: forgotten } });
    expect(await project(tenant)).toMatchObject({ deltas: 1 });
    expect((await getExperience(db.app, tenant, forgotten))?.corrections).toHaveLength(1);
    expect((await getExperience(db.app, tenant, kept))?.corrections).toHaveLength(1);

    expect(await forgetExperience({ pool: db.app, tenantId: tenant, ports: testPorts() }, forgotten, person)).toMatchObject({ forgotten: true, corrections_removed: 1 });
    expect((await getExperience(db.app, tenant, kept))?.corrections).toEqual([]);
    await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "experience", id: kept }, targetRef: { kind: "experience", id: forgotten } });
    expect(await project(tenant)).toMatchObject({ deltas: 0, suppressed: 1 });
  });

  it("korreksjoner som peker på kilden (tool_execution, task) lagres som digest, aldri rå nøkkel, og følger «glem»", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId });
    await project(tenant);
    const sources = [
      { kind: "tool_execution", id: key, experience: experienceIdFor(tenant, "tool_executions", key) },
      { kind: "task", id: taskId, experience: experienceIdFor(tenant, "tasks", taskId) }
    ];
    for (const source of sources) await appendCorrection(db.app, { tenant, person, experienceRef: { kind: source.kind, id: source.id } });
    expect(await project(tenant)).toMatchObject({ deltas: 2 });
    const stored = (await db.admin.query("SELECT prior_ref FROM ci_session_deltas WHERE tenant_id = $1 ORDER BY prior_ref", [tenant])).rows.map((r) => (r as { prior_ref: string }).prior_ref);
    expect(stored).toEqual([`task:${keyDigest(taskId)}`, `tool_execution:${keyDigest(key)}`]);
    expect(await dumpCiRows(db.admin)).not.toContain(key);

    for (const source of sources) {
      expect((await getExperience(db.app, tenant, source.experience))?.corrections, source.kind).toHaveLength(1);
      expect(await forgetExperience({ pool: db.app, tenantId: tenant, ports: testPorts() }, source.experience, person), source.kind).toMatchObject({ forgotten: true, corrections_removed: 1 });
      // En ny korreksjon etter glemmingen: merkets digest sperrer den, uansett hvilken av referansene som peker.
      await appendCorrection(db.app, { tenant, person, experienceRef: { kind: source.kind, id: source.id } });
      await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "session", id: "session-annen" }, targetRef: { kind: source.kind, id: source.id } });
      expect(await project(tenant), source.kind).toMatchObject({ deltas: 0, suppressed: 2 });
    }
    expect((await db.admin.query("SELECT 1 FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows).toHaveLength(0);
  });

  it("glem og opprydding tar slettevernet FØRST: feiler det, røres ingenting", async () => {
    const s = await seed();
    const before = await dumpCiRows(db.admin);
    const ports = { ...testPorts(), fence: async (): Promise<void> => { throw new Error("vern"); } };
    await expect(forgetExperience({ pool: db.app, tenantId: s.tenant, ports }, s.toolExperience, s.person)).rejects.toThrow("vern");
    await expect(purgeExpiredExperiences({ pool: db.app, tenantId: s.tenant, windows, ports })).rejects.toThrow("vern");
    await expect(purgeExpiredExperiences({ pool: db.app, tenantId: s.tenant, windows, ports, dryRun: true })).rejects.toThrow("vern");
    expect(await dumpCiRows(db.admin)).toBe(before);
  });

  it("et «glemt» merke kan ikke oppheves, og slettes bare av en slettetransaksjon", async () => {
    const s = await seed();
    await forgetExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts() }, s.toolExperience, s.person);
    const where = "tenant_id = $1 AND disposition = 'suppressed'";
    await expect(db.admin.query(`UPDATE ci_capture_marks SET disposition = 'captured' WHERE ${where}`, [s.tenant])).rejects.toThrow("ci_suppression_is_final");
    await expect(db.admin.query(`DELETE FROM ci_capture_marks WHERE ${where}`, [s.tenant])).rejects.toThrow("ci_suppression_is_final");
    await expect(asApp(s.tenant, ALL, (c) => c.query(`DELETE FROM ci_capture_marks WHERE ${where}`, [s.tenant]))).rejects.toThrow("ci_suppression_is_final");
    // To merker: verktøyraden og gravsteinen for erfaringsreferansen.
    expect(await asApp(s.tenant, ALL, async (c) => {
      await c.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      return (await c.query(`DELETE FROM ci_capture_marks WHERE ${where}`, [s.tenant])).rowCount;
    })).toBe(2);
  });

  it("prosjektorens merkeskriving rører aldri et sperret merke og feiler ikke på det", async () => {
    await asApp(a.tenant, ALL, async (c) => {
      const mark = { sourceId: "tasks" as const, sourceDigest: keyDigest("sperret-merke"), state: "x", anchorAt: new Date().toISOString() };
      await setMark(c, a.tenant, { ...mark, disposition: "suppressed" });
      await setMark(c, a.tenant, { ...mark, disposition: "captured" });
      expect((await c.query("SELECT disposition FROM ci_capture_marks WHERE tenant_id = $1 AND source_digest = $2", [a.tenant, mark.sourceDigest])).rows).toEqual([{ disposition: "suppressed" }]);
    });
  });

  it("en glemming midt i en projeksjonsrunde gjenoppliver ikke erfaringen", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId });
    await project(tenant);
    const id = experienceIdFor(tenant, "tool_executions", key);
    // Kilden skrives på nytt, så neste runde har raden som kandidat og må oppdatere den fangede erfaringen.
    await db.admin.query("UPDATE tool_executions SET executed_at = now() + interval '1 second' WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, key]);
    const round = holdBefore(db.app, /UPDATE ci_experiences SET outcome_status/);
    const projecting = runExperienceProjection({ pool: round.pool, tenantId: tenant, ports: testPorts(), windows });
    await round.held;
    const forgetting = forgetExperience({ pool: db.app, tenantId: tenant, ports: testPorts() }, id, person);
    // Uten felles lås ville glemmingen fullført her, og runden etterpå skrevet erfaringen tilbake.
    await Promise.race([forgetting, new Promise((resolve) => setTimeout(resolve, 1_500))]);
    round.release();
    await projecting;
    expect(await forgetting).toMatchObject({ forgotten: true });
    expect(await getExperience(db.app, tenant, id)).toBeUndefined();
    expect((await db.admin.query("SELECT disposition FROM ci_capture_marks WHERE tenant_id = $1 AND source_id = 'tool_executions'", [tenant])).rows).toEqual([{ disposition: "suppressed" }]);
  });
});

describe("oppbevaringsoppryddingen", () => {
  const row = (tenant: string, over: Partial<ExperienceRow>): ExperienceRow => {
    const key = `ret-${randomUUID()}`;
    return {
      tenantId: tenant, experienceId: experienceIdFor(tenant, "tasks", key), space: "business", personId: null, taskId: null, sessionId: null, sourceId: "tasks", sourceDigest: keyDigest(key), sourceRef: keyDigest(key),
      situationDigest: null, traceRef: null, experienceType: "task_outcome", taskFamily: "UNKNOWN", familyReason: "no_rule", riskCeiling: null, dataSensitivity: null, learningBlocks: ["unknown_family"], missingFacts: [],
      features: {}, outcome: { status: "UNKNOWN", basis: "no_evidence" }, outcomeObservedAt: new Date().toISOString(), occurredAt: new Date().toISOString(), observedAt: new Date().toISOString(), retentionDays: 30, ...over
    };
  };

  it("sletter kun utløpte rader og gamle merker (aldri «glemt»), og reviderer tellere", async () => {
    const { tenant } = await freshTenant(db.admin);
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const expired = row(tenant, { observedAt: old, occurredAt: old, outcomeObservedAt: old });
    const fresh = row(tenant, {});
    const situation = row(tenant, { sourceId: "situation_signal_log", experienceType: "situation_observed", situationDigest: keyDigest("sit"), features: { stage: "ignore", priority: "normal", notified: false } });
    const held = row(tenant, { sourceId: "situation_signal_log", experienceType: "situation_observed", situationDigest: keyDigest("sit2"), features: { stage: "ignore", priority: "normal", notified: false } });
    const auditLog: Array<Record<string, unknown>> = [];
    await asApp(tenant, "business", async (c) => {
      await writeExperience(c, expired);
      await writeExperience(c, fresh);
      await writeExperience(c, situation);
      await writeExperience(c, held);
      await c.query("COMMIT");
    });
    const missed = async (experienceId: string, days: number): Promise<string> => {
      const id = `mop_${randomUUID().replaceAll("-", "")}`;
      await db.admin.query(
        `INSERT INTO ci_missed_opportunities (tenant_id, opportunity_id, memory_space_id, experience_id, person_id, situation_digest, hindsight_boundary, decision_stage, decision_priority, decision_notified,
           why_no_action, later_signal_digest, later_stage, later_priority, later_observed_at, severity, retain_until)
         SELECT tenant_id, $2, memory_space_id, experience_id, person_id, situation_digest, observed_at, 'ignore', 'normal', false, 'engine_stage_ignore', $3, 'escalate', 'high', observed_at + interval '1 minute', 'high', now() + make_interval(days => $5)
           FROM ci_experiences WHERE tenant_id = $1 AND experience_id = $4`,
        [tenant, id, keyDigest("senere"), experienceId, days]
      );
      return id;
    };
    // En utløpt unnlatelse og en utløpt korreksjon (med erfaringer som ikke er utløpt) skal bort for seg; én av hver som IKKE er utløpt skal stå.
    await missed(situation.experienceId, -1);
    const heldMissed = await missed(held.experienceId, 30);
    await insertExpiredDelta(db.admin, tenant);
    await db.admin.query(
      `INSERT INTO ci_session_deltas (tenant_id, delta_id, memory_space_id, event_digest, correction_type, correction_scope, confirmation, prior_ref, corrected_at, retain_until)
       VALUES ($1, 'sd_' || md5('ikke-utlopt'), 'personal', 'k_' || md5('ikke-utlopt'), 'correction', 'session', 'confirmed', 'session:k_' || md5('ikke-utlopt'), now(), now() + interval '30 days')`,
      [tenant]
    );
    const mark = (source: string, digest: string, disposition: string, daysAgo: number): Promise<unknown> =>
      db.admin.query("INSERT INTO ci_capture_marks (tenant_id, source_id, source_digest, disposition, source_state, anchor_at) VALUES ($1, $2, $3, $4, 's', now() - make_interval(days => $5))", [tenant, source, keyDigest(digest), disposition, daysAgo]);
    await mark("situation_signal_log", "gammelt", "captured", 38);
    await mark("situation_signal_log", "nådetid", "excluded_restricted", 36);
    await mark("situation_signal_log", "glemt", "suppressed", 400);
    await mark("tool_executions", "nyere", "space_unknown", 100);
    const untouched = await dumpCiRows(db.admin);
    const dry = await purgeExpiredExperiences({ pool: db.app, tenantId: tenant, windows, ports: testPorts({ auditLog }), dryRun: true });
    expect(dry).toEqual({ experiences: 1, missed: 1, deltas: 1, marks: 1 });
    expect(await dumpCiRows(db.admin)).toBe(untouched);
    expect(auditLog).toEqual([]);
    const result = await purgeExpiredExperiences({ pool: db.app, tenantId: tenant, windows, ports: testPorts({ auditLog }) });
    expect(result).toEqual(dry);
    const left = (await db.admin.query("SELECT experience_id FROM ci_experiences WHERE tenant_id = $1 ORDER BY 1", [tenant])).rows.map((r) => (r as { experience_id: string }).experience_id);
    expect(left).toEqual([fresh.experienceId, situation.experienceId, held.experienceId].sort());
    expect((await db.admin.query("SELECT opportunity_id FROM ci_missed_opportunities WHERE tenant_id = $1", [tenant])).rows).toEqual([{ opportunity_id: heldMissed }]);
    expect((await db.admin.query("SELECT delta_id = 'sd_' || md5('ikke-utlopt') AS held FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows).toEqual([{ held: true }]);
    expect((await db.admin.query("SELECT source_digest FROM ci_capture_marks WHERE tenant_id = $1 ORDER BY 1", [tenant])).rows.map((r) => (r as { source_digest: string }).source_digest).sort()).toEqual(
      [keyDigest("nådetid"), keyDigest("glemt"), keyDigest("nyere")].sort()
    );
    expect(auditLog).toEqual([{ tenant_id: tenant, type: "ci.retention_purged", counts: result }]);
    expect(await purgeExpiredExperiences({ pool: db.app, tenantId: tenant, windows, ports: testPorts({ auditLog }) })).toEqual({ experiences: 0, missed: 0, deltas: 0, marks: 0 });
    expect(auditLog).toHaveLength(1);
  });

  it("oppryddingen rører ikke andre tenanter", async () => {
    const { tenant } = await freshTenant(db.admin);
    const before = await dumpCiRows(db.admin);
    await purgeExpiredExperiences({ pool: db.app, tenantId: tenant, windows, ports: testPorts() });
    expect(await dumpCiRows(db.admin)).toBe(before);
  });
});
