import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  correctExperience, experienceIdFor, experienceStats, forgetExperience, getExperience, listExperiences, purgeExpiredExperiences, retentionWindows, runExperienceProjection,
  type CorrectionAppend, type CorrectionTarget, type CorrectResult, type ProjectionReport
} from "../src/index.ts";
import { appendCorrection, freshTenant, insertSignal, insertSituation, insertToolExecution, insertTask, rearmToolExecution, startCiDb, testPorts, type CiDb } from "./support/ci-db.ts";

/**
 * WP-CI1b: eierrettelsen «dette stemmer ikke» i `modules/learning` (vernet rundt hendelsen) mot ekte Postgres og runtime-rollen. Selve hendelsen skrives av produsenten i apps/api (testet der); her brukes en opptaker
 * for `append`, slik at rekkefølge, låser, 404-matrisen, «allerede rettet», at erfaringen aldri endres, revisjonen, `corrected`-merket og prosjektorens vern mot en glemt erfaring kan bevises uten transporten.
 */
let db: CiDb;
const windows = retentionWindows();

beforeAll(async () => {
  db = await startCiDb("ci1bfix");
}, 300_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const project = (tenant: string): Promise<ProjectionReport> => runExperienceProjection({ pool: db.app, tenantId: tenant, ports: testPorts(), windows });

interface Seeded { tenant: string; person: string; experience: string; other: string; key: string; taskId: string }
/** To erfaringer (verktøyutførelser) i en fersk tenant. */
async function seed(): Promise<Seeded> {
  const { tenant, person } = await freshTenant(db.admin);
  const taskId = await insertTask(db.admin, { tenant, person });
  const key = await insertToolExecution(db.admin, { tenant, person, taskId });
  const otherKey = await insertToolExecution(db.admin, { tenant, person, taskId });
  await project(tenant);
  return { tenant, person, key, taskId, experience: experienceIdFor(tenant, "tool_executions", key), other: experienceIdFor(tenant, "tool_executions", otherKey) };
}

interface Recorder { append: CorrectionAppend; targets: CorrectionTarget[]; auditLog: Array<Record<string, unknown>> }
function recorder(result: "appended" | "already" = "appended"): Recorder {
  const targets: CorrectionTarget[] = [];
  const auditLog: Array<Record<string, unknown>> = [];
  return {
    targets,
    auditLog,
    append: async (_client, target) => {
      targets.push(target);
      return result === "already" ? { status: "already" } : { status: "appended", event_id: randomUUID(), trace_id: randomBytes(16).toString("hex") };
    }
  };
}

const actorOf = (person: string): { person_id: string; session_id: string } => ({ person_id: person, session_id: `sess-${randomUUID()}` });
const correct = (pool: pg.Pool, s: Pick<Seeded, "tenant">, experienceId: string, r: Recorder, person: string): Promise<CorrectResult> =>
  correctExperience({ pool, tenantId: s.tenant, ports: testPorts({ auditLog: r.auditLog }), append: r.append }, experienceId, actorOf(person));

const rowOf = async (tenant: string, experienceId: string): Promise<string | undefined> =>
  ((await db.admin.query("SELECT to_jsonb(e)::text AS j FROM ci_experiences e WHERE tenant_id = $1 AND experience_id = $2", [tenant, experienceId])).rows[0] as { j: string } | undefined)?.j;
const auditRows = async (tenant: string): Promise<number> => Number((await db.admin.query("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type = 'ci.experience_corrected'", [tenant])).rows[0].n);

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
const settledWithin = async (work: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([work.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

describe("404-matrisen: ukjent, glemt og annen tenants erfaring gir aldri en rettelse eller en rad", () => {
  it("ukjent id, en annen tenants id og en glemt erfaring: not_found, ingen hendelse og ingen revisjonsrad", async () => {
    const a = await seed();
    const b = await seed();
    const r = recorder();
    expect(await correct(db.app, a, `exp_${"0".repeat(32)}`, r, a.person)).toEqual({ status: "not_found" });
    expect(await correct(db.app, a, b.experience, r, a.person)).toEqual({ status: "not_found" });
    expect(await forgetExperience({ pool: db.app, tenantId: a.tenant, ports: testPorts() }, a.experience, a.person)).toMatchObject({ forgotten: true });
    expect(await correct(db.app, a, a.experience, r, a.person)).toEqual({ status: "not_found" });
    expect(r.targets).toEqual([]);
    expect(r.auditLog).toEqual([]);
    expect([await auditRows(a.tenant), await auditRows(b.tenant)]).toEqual([0, 0]);
    // Bs erfaring er urørt.
    expect(await rowOf(b.tenant, b.experience)).toBeDefined();
  });
});

describe("rettelsen", () => {
  it("skriver hendelsen for ERFARINGENS minneområde og jobb, reviderer kun referanser og endrer aldri erfaringen eller utfallet", async () => {
    const s = await seed();
    const before = await rowOf(s.tenant, s.experience);
    const r = recorder();
    const actor = actorOf(s.person);
    const result = await correctExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts({ auditLog: r.auditLog }), append: r.append }, s.experience, actor);
    expect(result).toEqual({ status: "corrected", experience_id: s.experience });
    expect(r.targets).toEqual([{ experience_id: s.experience, memory_space_id: "business", task_id: s.taskId, dedupe_key: expect.stringMatching(new RegExp(`^ci-correction:${s.experience}:k_[0-9a-f]{32}$`)) }]);
    expect(await rowOf(s.tenant, s.experience)).toBe(before);
    expect(r.auditLog).toHaveLength(1);
    expect(r.auditLog[0]).toMatchObject({ tenant_id: s.tenant, type: "ci.experience_corrected", counts: { corrections: 1 }, experience_id: s.experience, session_id: actor.session_id, task_id: s.taskId, actor_person_id: s.person });
    expect(Object.keys(r.auditLog[0] as Record<string, unknown>).sort()).toEqual(["actor_person_id", "counts", "event_id", "experience_id", "session_id", "task_id", "tenant_id", "trace_id", "type"]);
    expect(await auditRows(s.tenant)).toBe(1);
  });

  it("en erfaring uten jobb (et signal) gir verken task_id i målet eller i revisjonen", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const situation = await insertSituation(db.admin, { tenant });
    const signal = await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "ignore" });
    await project(tenant);
    const experience = experienceIdFor(tenant, "situation_signal_log", signal);
    const r = recorder();
    expect(await correct(db.app, { tenant }, experience, r, person)).toEqual({ status: "corrected", experience_id: experience });
    expect(r.targets).toEqual([{ experience_id: experience, memory_space_id: "home", task_id: null, dedupe_key: expect.stringMatching(new RegExp(`^ci-correction:${experience}:k_[0-9a-f]{32}$`)) }]);
    expect(r.auditLog[0]).not.toHaveProperty("task_id");
  });

  it("finnes hendelsen allerede: already_corrected, ingen ny revisjonsrad", async () => {
    const s = await seed();
    const r = recorder("already");
    expect(await correct(db.app, s, s.experience, r, s.person)).toEqual({ status: "already_corrected" });
    expect(r.auditLog).toEqual([]);
    expect(await auditRows(s.tenant)).toBe(0);
  });

  it("slettevernet tas FØRST: feiler det, røres ingenting og hendelsen skrives ikke", async () => {
    const s = await seed();
    const r = recorder();
    const ports = { ...testPorts(), fence: async (): Promise<void> => { throw new Error("fence_failed"); } };
    await expect(correctExperience({ pool: db.app, tenantId: s.tenant, ports, append: r.append }, s.experience, actorOf(s.person))).rejects.toThrow("fence_failed");
    expect(r.targets).toEqual([]);
  });

  it("feiler hendelsen, rulles hele transaksjonen tilbake (ingen revisjonsrad)", async () => {
    const s = await seed();
    const append: CorrectionAppend = async () => { throw new Error("outbox_unavailable"); };
    await expect(correctExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts(), append }, s.experience, actorOf(s.person))).rejects.toThrow("outbox_unavailable");
    expect(await auditRows(s.tenant)).toBe(0);
  });
});

describe("samtidig glem og rett: en glemt erfaring får aldri en rettelse", () => {
  it("rettelsen holder låsene mens hendelsen skrives: glemmingen VENTER, og rettelsen fjernes sammen med erfaringen", async () => {
    const s = await seed();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached = (): void => undefined;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    const order: string[] = [];
    const append: CorrectionAppend = async () => {
      reached();
      await gate;
      order.push("append_done");
      return { status: "appended", event_id: randomUUID(), trace_id: randomBytes(16).toString("hex") };
    };
    const correction = correctExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts(), append }, s.experience, actorOf(s.person));
    await held;
    const forgetting = forgetExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts() }, s.experience, s.person).then((result) => { order.push("forgot"); return result; });
    expect(await settledWithin(forgetting, 400)).toBe(false);
    release();
    expect(await correction).toEqual({ status: "corrected", experience_id: s.experience });
    expect(await forgetting).toMatchObject({ forgotten: true });
    expect(order).toEqual(["append_done", "forgot"]);
    expect(await rowOf(s.tenant, s.experience)).toBeUndefined();
  });

  it("glemmingen holder låsene: rettelsen venter og svarer not_found uten å skrive noe", async () => {
    const s = await seed();
    const held = holdBefore(db.app, /DELETE FROM ci_missed_opportunities/);
    const forgetting = forgetExperience({ pool: held.pool, tenantId: s.tenant, ports: testPorts() }, s.experience, s.person);
    await held.held;
    const r = recorder();
    const correction = correct(db.app, s, s.experience, r, s.person);
    expect(await settledWithin(correction, 400)).toBe(false);
    held.release();
    expect(await forgetting).toMatchObject({ forgotten: true });
    expect(await correction).toEqual({ status: "not_found" });
    expect(r.targets).toEqual([]);
    expect(await auditRows(s.tenant)).toBe(0);
  });
});

describe("`corrected` i listen og rettelsen i detaljene", () => {
  const flags = async (tenant: string): Promise<Record<string, boolean>> =>
    Object.fromEntries((await listExperiences(db.app, tenant, {})).map((row) => [String(row["experience_id"]), row["corrected"] as boolean]));

  const marked = async (tenant: string): Promise<string[]> => Object.entries(await flags(tenant)).filter(([, corrected]) => corrected).map(([id]) => id).sort();

  it("en bekreftet rettelse av erfaringen merker KUN den, og detaljene viser den; source_digest lekker aldri", async () => {
    const s = await seed();
    expect(Object.keys(await flags(s.tenant))).toEqual(expect.arrayContaining([s.experience, s.other]));
    expect(await marked(s.tenant)).toEqual([]);
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "experience", id: s.experience }, scope: "memory_space", space: "business" });
    await project(s.tenant);
    expect(await marked(s.tenant)).toEqual([s.experience]);
    const rows = await listExperiences(db.app, s.tenant, {});
    for (const row of rows) for (const key of ["source_digest", "outcome_epoch"]) expect(Object.keys(row)).not.toContain(key);
    const detail = await getExperience(db.app, s.tenant, s.experience);
    expect(Object.keys(detail!.experience)).not.toContain("source_digest");
    expect(detail?.corrections).toEqual([expect.objectContaining({ confirmation: "confirmed", correction_scope: "memory_space", prior_ref: `experience:${s.experience}` })]);
    expect((await experienceStats(db.app, s.tenant)).corrections).toBe(1);
  });

  it("ubekreftet rettelse teller ikke som rettet (men vises i detaljene); target_ref og kildens referanse (tool_execution) teller", async () => {
    const s = await seed();
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "experience", id: s.experience }, confirmation: "unconfirmed" });
    await project(s.tenant);
    expect(await flags(s.tenant)).toMatchObject({ [s.experience]: false });
    expect((await getExperience(db.app, s.tenant, s.experience))?.corrections).toHaveLength(1);
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "session", id: "sess-annet" }, targetRef: { kind: "experience", id: s.other } });
    await project(s.tenant);
    expect(await flags(s.tenant)).toMatchObject({ [s.experience]: false, [s.other]: true });
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "tool_execution", id: s.key } });
    await project(s.tenant);
    expect(await flags(s.tenant)).toMatchObject({ [s.experience]: true, [s.other]: true });
  });
});

describe("`corrected` gjelder utfallet slik det står nå", () => {
  const flagOf = async (tenant: string, experience: string): Promise<boolean | undefined> =>
    (await listExperiences(db.app, tenant, {})).find((row) => row["experience_id"] === experience)?.["corrected"] as boolean | undefined;

  /** Nøkkelen en eierrettelse ville fått for erfaringen slik den står NÅ (tas fra `append`-porten; ingen hendelse skrives). */
  const keyNow = async (tenant: string, experience: string, person: string): Promise<string> => {
    const r = recorder();
    expect(await correct(db.app, { tenant }, experience, r, person)).toMatchObject({ status: "corrected" });
    return r.targets[0]!.dedupe_key;
  };
  /** En mislykket verktøyutførelse (kan re-armes: en ny utførelse under samme nøkkel gir nytt utfall på samme erfaring). */
  async function failed(): Promise<{ tenant: string; person: string; key: string; experience: string }> {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId, status: "failed" });
    await project(tenant);
    return { tenant, person, key, experience: experienceIdFor(tenant, "tool_executions", key) };
  }
  /** Skriver eierrettelsens hendelse (samme kilde, nøkkel og omfang som produsenten), uten å kjøre prosjektoren. */
  const ownerEvent = (s: { tenant: string; experience: string }, person: string, dedupeKey: string, over: Partial<Parameters<typeof appendCorrection>[1]> = {}): Promise<string> =>
    appendCorrection(db.app, { tenant: s.tenant, person, space: "business", scope: "memory_space", experienceRef: { kind: "experience", id: s.experience }, dedupeKey, sourceSystem: "ci.experience-ledger", ...over });

  it("samme utfall gir samme nøkkel (et dobbeltklikk dedupes); et nytt utfall gir en ny nøkkel", async () => {
    const s = await failed();
    const first = await keyNow(s.tenant, s.experience, s.person);
    expect(await keyNow(s.tenant, s.experience, s.person)).toBe(first);
    await rearmToolExecution(db.admin, s.tenant, s.key, "succeeded");
    // Før prosjektoren har lest kilden står erfaringen med det gamle utfallet, og nøkkelen er uendret.
    expect(await keyNow(s.tenant, s.experience, s.person)).toBe(first);
    await project(s.tenant);
    expect(await keyNow(s.tenant, s.experience, s.person)).not.toBe(first);
  });

  it("en ny utførelse som ender LIKT (FAILED igjen) er også et nytt utfall: kan rettes på nytt", async () => {
    const s = await failed();
    const first = await keyNow(s.tenant, s.experience, s.person);
    await ownerEvent(s, s.person, first);
    await rearmToolExecution(db.admin, s.tenant, s.key, "failed");
    expect(await project(s.tenant)).toMatchObject({ upgraded: 1 });
    expect((await rowOf(s.tenant, s.experience))).toContain('"FAILED"');
    expect(await flagOf(s.tenant, s.experience)).toBe(false);
    expect(await keyNow(s.tenant, s.experience, s.person)).not.toBe(first);
    // Samme kilderad lest en gang til (uendret): ingen ny observasjon.
    expect(await project(s.tenant)).toMatchObject({ upgraded: 0, captured: 0 });
  });

  it("et utfall som verifiseres med SAMME observasjonstid (en hengende kjøring som fullfører) er også et nytt utfall", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId, status: "reserved", executedDaysAgo: 1 });
    await project(tenant);
    const experience = experienceIdFor(tenant, "tool_executions", key);
    const first = await keyNow(tenant, experience, person);
    await db.admin.query("UPDATE tool_executions SET status = 'succeeded' WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, key]);
    expect(await project(tenant)).toMatchObject({ upgraded: 1 });
    expect(await keyNow(tenant, experience, person)).not.toBe(first);
  });

  it("en hendelse med eiernøkkelen fra en annen kilde, ubetrodd eller ubekreftet, er ikke en eierrettelse", async () => {
    const s = await failed();
    const key = await keyNow(s.tenant, s.experience, s.person);
    await ownerEvent(s, s.person, key, { sourceSystem: "core.event-transport" });
    expect(await flagOf(s.tenant, s.experience)).toBe(false);
    const other = await failed();
    await ownerEvent(other, other.person, await keyNow(other.tenant, other.experience, other.person), { trust: "untrusted" });
    expect(await flagOf(other.tenant, other.experience)).toBe(false);
    const unconfirmed = await failed();
    await ownerEvent(unconfirmed, unconfirmed.person, await keyNow(unconfirmed.tenant, unconfirmed.experience, unconfirmed.person), { confirmation: "unconfirmed" });
    expect(await flagOf(unconfirmed.tenant, unconfirmed.experience)).toBe(false);
  });

  it("detaljene merker hver rettelse med om den gjelder utfallet slik det står nå; den interne utfallsreferansen vises ikke", async () => {
    const s = await failed();
    await ownerEvent(s, s.person, await keyNow(s.tenant, s.experience, s.person));
    await project(s.tenant);
    expect((await getExperience(db.app, s.tenant, s.experience))?.corrections).toEqual([expect.objectContaining({ prior_ref: `experience:${s.experience}`, target_ref: null, current_outcome: true })]);
    await rearmToolExecution(db.admin, s.tenant, s.key, "succeeded");
    await project(s.tenant);
    expect((await getExperience(db.app, s.tenant, s.experience))?.corrections).toEqual([expect.objectContaining({ target_ref: null, current_outcome: false })]);
  });

  it("eierrettelsen telles fra hendelsen uten prosjektør, og bare for utfallet den gjaldt; historikken står i detaljene", async () => {
    const s = await failed();
    await ownerEvent(s, s.person, await keyNow(s.tenant, s.experience, s.person));
    expect(await flagOf(s.tenant, s.experience)).toBe(true); // ingen projeksjonsrunde ennå
    await project(s.tenant);
    expect(await flagOf(s.tenant, s.experience)).toBe(true);
    await rearmToolExecution(db.admin, s.tenant, s.key, "succeeded");
    await project(s.tenant);
    expect(await flagOf(s.tenant, s.experience)).toBe(false);
    expect((await getExperience(db.app, s.tenant, s.experience))?.corrections).toHaveLength(1);
    await ownerEvent(s, s.person, await keyNow(s.tenant, s.experience, s.person));
    expect(await flagOf(s.tenant, s.experience)).toBe(true);
  });

  it("en eierrettelse av det GAMLE utfallet som prosjektoren leser etter en ny utførelse merker ikke det nye", async () => {
    const s = await failed();
    const first = await keyNow(s.tenant, s.experience, s.person);
    await rearmToolExecution(db.admin, s.tenant, s.key, "succeeded"); // ikke lest ennå: eieren så det gamle utfallet
    await ownerEvent(s, s.person, first);
    expect(await project(s.tenant)).toMatchObject({ deltas: 1 });
    expect(await flagOf(s.tenant, s.experience)).toBe(false);
  });

  it("en bekreftet rettelse fra en annen produsent teller bare når den ikke er eldre enn utfallet", async () => {
    const s = await failed();
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "tool_execution", id: s.key } });
    await project(s.tenant);
    expect(await flagOf(s.tenant, s.experience)).toBe(true);
    await rearmToolExecution(db.admin, s.tenant, s.key, "succeeded");
    await project(s.tenant);
    expect(await flagOf(s.tenant, s.experience)).toBe(false);
  });

  it("slettes RETTEREN etter rettelsen men før prosjekteringen, fanges den aldri og teller ikke (erfaringen tilhører en annen og står)", async () => {
    const s = await failed();
    const corrector = `ci1b-r-${randomUUID()}`;
    await ownerEvent(s, corrector, await keyNow(s.tenant, s.experience, s.person));
    expect(await flagOf(s.tenant, s.experience)).toBe(true);
    await db.admin.query(
      "INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, started_at, completed_at) VALUES ($1, $2, 'person', $3::jsonb, 'completed', now(), now())",
      [`er-${randomUUID()}`, s.tenant, JSON.stringify({ person_id: corrector })]
    );
    expect(await flagOf(s.tenant, s.experience)).toBe(false);
    expect(await project(s.tenant)).toMatchObject({ deltas: 0, suppressed: 1 });
    expect((await db.admin.query("SELECT count(*)::int AS n FROM ci_session_deltas WHERE tenant_id = $1", [s.tenant])).rows[0].n).toBe(0);
    expect(await rowOf(s.tenant, s.experience)).toBeDefined();
  });
});

describe("rettelsesdeltaet lever aldri lenger enn erfaringen", () => {
  const windowsOf = async (tenant: string): Promise<{ experience: string; delta: string; never_later: boolean }[]> =>
    (await db.admin.query(
      `SELECT e.retain_until::text AS experience, d.retain_until::text AS delta, d.retain_until <= e.retain_until AS never_later
         FROM ci_session_deltas d JOIN ci_experiences e ON e.tenant_id = d.tenant_id AND d.prior_ref = 'experience:' || e.experience_id WHERE d.tenant_id = $1`,
      [tenant]
    )).rows;
  /** Simulerer at `days` dager går: fristene flyttes bakover (triggerne er slått av i denne ene transaksjonen). */
  async function passDays(tenant: string, days: number): Promise<void> {
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      for (const table of ["ci_experiences", "ci_session_deltas"]) await client.query(`UPDATE ${table} SET retain_until = retain_until - make_interval(days => $2) WHERE tenant_id = $1`, [tenant, days]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  }

  it("et signals erfaring (30 d) gir et delta med samme frist: oppryddingen fjerner begge, og telleren går til null", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const situation = await insertSituation(db.admin, { tenant });
    const signal = await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "ignore" });
    await project(tenant);
    const experience = experienceIdFor(tenant, "situation_signal_log", signal);
    await appendCorrection(db.app, { tenant, person, space: "home", experienceRef: { kind: "experience", id: experience } });
    await project(tenant);
    const rows = await windowsOf(tenant);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.delta).toBe(rows[0]!.experience);
    await passDays(tenant, 31);
    await purgeExpiredExperiences({ pool: db.app, tenantId: tenant, windows, ports: testPorts() });
    expect((await experienceStats(db.app, tenant)).corrections).toBe(0);
    expect((await listExperiences(db.app, tenant, {}))).toEqual([]);
  });

  it("gjelder også en rettelse som peker på kilden (verktøykall), og en rettelse uten erfaring beholder hendelsesvinduet (180 d)", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId, executedDaysAgo: 100 });
    await project(tenant);
    await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "tool_execution", id: key } });
    await appendCorrection(db.app, { tenant, person, experienceRef: { kind: "session", id: "sess-uten-erfaring" } });
    await project(tenant);
    const found = (await db.admin.query(
      `SELECT d.prior_ref LIKE 'session:%' AS sessions, d.retain_until <= e.retain_until AS never_later, d.retain_until > now() + interval '170 days' AS full_window
         FROM ci_session_deltas d CROSS JOIN ci_experiences e WHERE d.tenant_id = $1 AND e.tenant_id = $1 AND e.source_id = 'tool_executions' ORDER BY 1`,
      [tenant]
    )).rows as Array<{ sessions: boolean; never_later: boolean; full_window: boolean }>;
    expect(found).toEqual([{ sessions: false, never_later: true, full_window: false }, { sessions: true, never_later: false, full_window: true }]);
  });
});

describe("prosjektoren fanger aldri en rettelse av en erfaring som ikke finnes", () => {
  it("ukjent erfarings-id (også sammen med en kjent): hendelsen undertrykkes, ingen delta og ingen rest", async () => {
    const s = await seed();
    const ghost = `exp_${randomBytes(16).toString("hex")}`;
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "experience", id: ghost } });
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "experience", id: s.experience }, targetRef: { kind: "experience", id: ghost } });
    const report = await project(s.tenant);
    expect([report.deltas, report.suppressed]).toEqual([0, 2]);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM ci_session_deltas WHERE tenant_id = $1", [s.tenant])).rows[0].n).toBe(0);
    // Kontrollen: en rettelse av to kjente erfaringer fanges.
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "experience", id: s.experience }, targetRef: { kind: "experience", id: s.other } });
    expect((await project(s.tenant)).deltas).toBe(1);
  });

  it("en ulest rettelse av en erfaring som glemmes før neste runde undertrykkes, også via kildens referanse", async () => {
    const s = await seed();
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "experience", id: s.experience } });
    await appendCorrection(db.app, { tenant: s.tenant, person: s.person, experienceRef: { kind: "tool_execution", id: s.key } });
    await forgetExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts() }, s.experience, s.person);
    const report = await project(s.tenant);
    expect([report.deltas, report.suppressed]).toEqual([0, 2]);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM ci_session_deltas WHERE tenant_id = $1", [s.tenant])).rows[0].n).toBe(0);
    expect(await rowOf(s.tenant, s.experience)).toBeUndefined();
    // Den andre erfaringen (annen kilderad) er urørt.
    expect(await rowOf(s.tenant, s.other)).toBeDefined();
  });
});
