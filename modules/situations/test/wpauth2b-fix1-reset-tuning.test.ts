import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { openingDetectionKey, type HomeObservation } from "../src/home-bridge.ts";
import { SituationSignalBus } from "../src/signal-bus.ts";
import { FeedbackService } from "../src/tuning.ts";
import { actorOwner, minutesAgo, NOW, OWNER, startG4Db, TENANT_A, type G4Db } from "./support/wpg4-db.ts";

/**
 * WP-AUTH2b fiksrunde 1, F5 (review A-L1 + B-F5): `situations.reset_rule_tuning` står som `internal_audited` («revisjonsraden ER readback»), men `resetTuning` brukte ventende stemmer (`UPDATE situation_feedback`)
 * også når ingen tuning-rad fantes, uten revisjonsrad. Nå skrives revisjonsraden UBETINGET når noe ble endret (`removed` + `consumed_votes`) og ingenting når det er en ren no-op. Og: revisjonen ligger i SAMME transaksjon som endringen
 * (atferdsbevis: svikter revisjonsskrivingen, rulles både slettingen og stemmebruken tilbake) - det AST-vakten kun sjekker strukturelt. Ekte embedded Postgres (NOSUPERUSER/NOBYPASSRLS-rolle, FORCE RLS).
 */
const RULE = "home_assistant:door_open_too_long";
const owner = { owner_person_id: OWNER };

let db: G4Db;
let bus: SituationSignalBus;
let clock = NOW;
let feedback: FeedbackService;
/** `audit_events` er append-only og tømmes ikke av `db.reset()`: hver test teller kun revisjonsrader skrevet ETTER sin egen start. */
let auditBaseline = 0;

beforeAll(async () => {
  db = await startG4Db("auth2bfix1reset");
  bus = new SituationSignalBus({ pool: db.appPool, engine: db.engine, domainPauses: db.domainPauses, subscriptions: (t, s) => db.registry.listEnabled(t, s), flapDamping: false, now: () => NOW });
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);
beforeEach(async () => {
  await db.reset();
  clock = NOW;
  feedback = new FeedbackService(db.appPool, owner, true, () => clock);
  await db.registry.subscribe(TENANT_A, "home", { source: "home_assistant", event_type: "door_open_too_long", filter: { entities: [{ entity_id: "binary_sensor.inngang", role: "door" }] } }, actorOwner);
  auditBaseline = Number((await db.adminPool.query(`SELECT coalesce(max(audit_id), 0)::text AS id FROM audit_events`)).rows[0].id);
});

const door = (minutes: number): HomeObservation => ({ source: "home_assistant", entity_id: "binary_sensor.inngang", role: "door", state: "on", last_changed: minutesAgo(minutes) });
async function seedDoors(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const out = await bus.publishBatch(TENANT_A, "home", [door(16 + i)]);
    expect(out.evaluated, `dør ${i}`).toBe(1);
    const row = await db.engine.findByDetectionKey(TENANT_A, "home", openingDetectionKey("binary_sensor.inngang", Date.parse(minutesAgo(16 + i))));
    ids.push(row!.situation_id);
  }
  return ids;
}
async function vote(situationId: string, verdict: string, minutesLater = 1): Promise<void> {
  clock += minutesLater * 60_000;
  await feedback.submit(TENANT_A, "home", situationId, verdict, actorOwner);
}
const pending = async (): Promise<number> => (await db.adminPool.query(`SELECT count(*)::int AS n FROM situation_feedback WHERE rule_key = $1 AND consumed_at IS NULL`, [RULE])).rows[0].n;
const tuningThreshold = async (): Promise<number | undefined> => (await db.adminPool.query(`SELECT threshold::float8 AS threshold FROM situation_rule_tuning WHERE rule_key = $1`, [RULE])).rows[0]?.threshold;
const resetAudits = async () =>
  (await db.adminPool.query(`SELECT decision, tool_id, action, capability_class, person_id, session_id, task_id, payload FROM audit_events WHERE type = 'situation.rule_tuning_reset' AND audit_id > $1 ORDER BY audit_id`, [auditBaseline])).rows as Array<{
    decision: string; tool_id: string; action: string; capability_class: string; person_id: string; session_id: string | null; task_id: string | null; payload: Record<string, unknown>;
  }>;

/** En pool der KUN revisjonsskrivingen (`INSERT INTO audit_events`) feiler: alt annet går mot den ekte databasen. */
function poolWhereAuditFails(real: pg.Pool): pg.Pool {
  return {
    connect: async () => {
      const client = await real.connect();
      return new Proxy(client, {
        get(target, prop) {
          if (prop === "query") {
            return async (...args: unknown[]) => {
              const first = args[0];
              const text = typeof first === "string" ? first : ((first as { text?: string } | undefined)?.text ?? "");
              if (/INSERT INTO audit_events/i.test(text)) throw new Error("audit_unavailable");
              return (target.query as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        }
      });
    }
  } as unknown as pg.Pool;
}

describe("F5: tilbakestilling av regeltuning reviderer alt den endrer, og ingenting den ikke endrer", () => {
  it("uten tuning-rad og med én ventende stemme: stemmen brukes OG én revisjonsrad skrives (removed:false, consumed_votes:1, ingen `from`), merket med person, økt og oppgave", async () => {
    const [id] = await seedDoors(1);
    await vote(id!, "noise");
    expect(await pending()).toBe(1);
    expect(await tuningThreshold()).toBeUndefined();
    expect(await resetAudits()).toHaveLength(0);

    expect(await feedback.resetTuning(TENANT_A, "home", RULE, { ...actorOwner, task_id: "task-reset-1" })).toBe(false);

    expect(await pending()).toBe(0);
    const audits = await resetAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ decision: "reset", tool_id: "situations", action: "reset_rule_tuning", capability_class: "C", person_id: OWNER, session_id: "sess-g4", task_id: "task-reset-1" });
    expect(audits[0]!.payload).toEqual({ rule_key: RULE, memory_space: "home", removed: false, consumed_votes: 1 });
  }, 120_000);

  it("ren no-op (ingen rad og ingen ventende stemmer): returnerer false, endrer ingenting og skriver ingen revisjon (også ved gjentatt kall)", async () => {
    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(false);
    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(false);
    expect(await resetAudits()).toHaveLength(0);
    // etter en stemme + én tilbakestilling er neste kall igjen en ren no-op: stemmen er brukt og telles ikke på nytt
    const [id] = await seedDoors(1);
    await vote(id!, "useful");
    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(false);
    expect(await resetAudits()).toHaveLength(1);
    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(false);
    expect(await resetAudits()).toHaveLength(1);
  }, 120_000);

  it("med tuning-rad og to ventende stemmer: raden fjernes, stemmene brukes og revisjonen bærer removed:true, consumed_votes:2 og `from` (uendret felt)", async () => {
    const ids = await seedDoors(5);
    for (const id of ids.slice(0, 3)) await vote(id, "noise");
    expect(await tuningThreshold()).toBe(20);
    await vote(ids[3]!, "noise", 60);
    await vote(ids[4]!, "noise", 60);
    expect(await pending()).toBe(2);

    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(true);

    expect(await tuningThreshold()).toBeUndefined();
    expect(await pending()).toBe(0);
    const audits = await resetAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.payload).toEqual({ rule_key: RULE, memory_space: "home", removed: true, consumed_votes: 2, from: 20 });
  }, 120_000);

  it("kun tuning-rad uten ventende stemmer: raden fjernes og revisjonen bærer removed:true, consumed_votes:0", async () => {
    const ids = await seedDoors(3);
    for (const id of ids) await vote(id, "noise");
    expect(await tuningThreshold()).toBe(20);
    expect(await pending()).toBe(0);
    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(true);
    expect((await resetAudits())[0]!.payload).toEqual({ rule_key: RULE, memory_space: "home", removed: true, consumed_votes: 0, from: 20 });
  }, 120_000);

  it("revisjonen ligger i SAMME transaksjon som endringen: svikter revisjonsskrivingen, rulles BÅDE slettingen og stemmebruken tilbake (ingen halv tilbakestilling)", async () => {
    const ids = await seedDoors(5);
    for (const id of ids.slice(0, 3)) await vote(id, "noise");
    await vote(ids[3]!, "noise", 60);
    await vote(ids[4]!, "noise", 60);
    expect(await tuningThreshold()).toBe(20);
    expect(await pending()).toBe(2);

    const broken = new FeedbackService(poolWhereAuditFails(db.appPool), owner, true, () => clock);
    await expect(broken.resetTuning(TENANT_A, "home", RULE, actorOwner)).rejects.toThrow("audit_unavailable");

    expect(await tuningThreshold()).toBe(20);
    expect(await pending()).toBe(2);
    expect(await resetAudits()).toHaveLength(0);
    // …og samme sak for «kun stemmer»: feiler revisjonen, brukes ingen stemme
    await db.adminPool.query(`DELETE FROM situation_rule_tuning WHERE rule_key = $1`, [RULE]);
    await expect(broken.resetTuning(TENANT_A, "home", RULE, actorOwner)).rejects.toThrow("audit_unavailable");
    expect(await pending()).toBe(2);
    expect(await resetAudits()).toHaveLength(0);
    // den friske tjenesten fullfører, så feilen lå i revisjonen og ikke i testoppsettet
    expect(await feedback.resetTuning(TENANT_A, "home", RULE, actorOwner)).toBe(false);
    expect(await pending()).toBe(0);
    expect((await resetAudits())[0]!.payload).toEqual({ rule_key: RULE, memory_space: "home", removed: false, consumed_votes: 2 });
  }, 120_000);
});
