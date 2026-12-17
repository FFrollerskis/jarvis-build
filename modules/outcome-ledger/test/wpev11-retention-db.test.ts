import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OUTCOME_LEARNABLE_SPACES } from "@jarvis/contracts";
import { OutcomeLedgerError } from "../src/errors.ts";
import { runOutcomeRetention } from "../src/writer.ts";
import { adminCount, seedTenants, startLedgerDb, type LedgerDb } from "./support/db.ts";
import { PERSON_A, PERSON_B, TENANT_A, TENANT_B } from "./support/fixtures.ts";
import { actionRow, base, decisionRow, experimentRow, mustInsert, observationRow } from "./support/raw.ts";

/**
 * WP-EV11 punkt 6 (c): oppbevaring mot ekte Postgres 16 (kjørt som appens rolle, NOSUPERUSER/NOBYPASSRLS, slik runtime gjør det). Gamle rader settes inn med en egen superbruker-tilkobling i `replica`-modus (triggeren som setter `recorded_at`
 * fra DB-klokka gjelder da ikke, og FK-ene er ikke håndhevet: testen setter selv inn konsistente rader). Alle tidspunkter er relative til nå, og grensetestene bruker en times margin (maskinen og databasen deler klokke).
 */

const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

let db: LedgerDb;
let seeder: pg.Client;

interface TreeSpec {
  readonly tenant?: string;
  readonly space?: string;
  /** Alder på beslutningen (ms). */
  readonly decisionAge: number;
  /** Alder per handling (ms). */
  readonly actionAges?: readonly number[];
  /** Alder per observasjon (ms); observasjon n erstatter observasjon n-1 (en kjede i samme tre). */
  readonly observationAges?: readonly number[];
  /** Alder på eksperimentet beslutningen peker på (ms); utelatt = en beslutning uten eksperiment. */
  readonly experimentAge?: number;
}

interface Tree {
  readonly experiment: string | null;
  readonly decision: string;
  readonly actions: string[];
  readonly observations: string[];
}

async function seedTree(spec: TreeSpec): Promise<Tree> {
  const scope = base(spec.tenant ?? TENANT_A, spec.space ?? "business");
  let experiment: string | null = null;
  if (spec.experimentAge !== undefined) {
    experiment = await mustInsert(seeder, "outcome_ledger_experiments", experimentRow({ ...scope, recorded_at: ago(spec.experimentAge), registered_at: ago(spec.experimentAge + DAY) }));
  }
  const decision = await mustInsert(
    seeder,
    "outcome_ledger_decisions",
    decisionRow({ ...scope, recorded_at: ago(spec.decisionAge), decided_at: ago(spec.decisionAge + 60_000), ...(experiment === null ? {} : { experiment_id: experiment, arm: "variant_b" }) })
  );
  const actions: string[] = [];
  for (const age of spec.actionAges ?? []) actions.push(await mustInsert(seeder, "outcome_ledger_actions", actionRow(decision, { ...scope, recorded_at: ago(age) })));
  const observations: string[] = [];
  for (const age of spec.observationAges ?? []) {
    const previous = observations[observations.length - 1];
    observations.push(
      await mustInsert(seeder, "outcome_ledger_observations", observationRow(decision, experiment, experiment === null ? null : "variant_b", { ...scope, recorded_at: ago(age), ...(previous === undefined ? {} : { supersedes: previous }) }))
    );
  }
  return { experiment, decision, actions, observations };
}

const TABLES = ["outcome_ledger_observations", "outcome_ledger_actions", "outcome_ledger_decisions", "outcome_ledger_experiments"] as const;

async function rowCounts(tenant: string, space: string): Promise<Record<(typeof TABLES)[number], number>> {
  const out = {} as Record<(typeof TABLES)[number], number>;
  for (const t of TABLES) out[t] = await adminCount(db.adminPool, t, "tenant_id = $1 AND memory_space_id = $2", [tenant, space]);
  return out;
}

async function ids(table: (typeof TABLES)[number], tenant: string, space: string): Promise<string[]> {
  const r = await db.adminPool.query<{ id: string }>(`SELECT id FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY id`, [tenant, space]);
  return r.rows.map((x) => x.id);
}

interface AuditRow {
  readonly person_id: string;
  readonly actor_kind: string;
  readonly decision: string;
  readonly capability_class: string;
  readonly payload: Record<string, unknown>;
}

async function retentionAudit(tenant: string): Promise<AuditRow[]> {
  const r = await db.adminPool.query<AuditRow>("SELECT person_id, actor_kind, decision, capability_class, payload FROM audit_events WHERE tenant_id = $1 AND type = 'outcome_ledger.retention_swept' ORDER BY at, audit_id", [tenant]);
  return r.rows;
}

beforeAll(async () => {
  db = await startLedgerDb("ev11-retention");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
  seeder = await db.connect("admin");
  await seeder.query("SET session_replication_role = replica");
}, 180_000);

afterAll(async () => {
  await seeder?.end();
  await db?.stop();
});

beforeEach(async () => {
  // Superbrukeren i replica-modus: ingen triggere, så rader kan slettes i rekkefølge uten at testene lekker til hverandre.
  for (const t of TABLES) await seeder.query(`DELETE FROM ${t}`);
});

describe("WP-EV11 oppbevaring: hva som slettes", () => {
  it("et gammelt beslutningstre slettes barn først (inkl. en erstatningskjede), og eksperimentet uten beslutning følger etter", async () => {
    await seedTree({ decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY, 100 * DAY - HOUR], experimentAge: 100 * DAY });
    expect(await rowCounts(TENANT_A, "business")).toEqual({ outcome_ledger_observations: 2, outcome_ledger_actions: 1, outcome_ledger_decisions: 1, outcome_ledger_experiments: 1 });
    const result = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(result).toEqual({ tenant_id: TENANT_A, decisions_deleted: 1, actions_deleted: 1, observations_deleted: 2, experiments_deleted: 1, more_pending: false });
    expect(await rowCounts(TENANT_A, "business")).toEqual({ outcome_ledger_observations: 0, outcome_ledger_actions: 0, outcome_ledger_decisions: 0, outcome_ledger_experiments: 0 });
  });

  it("en gammel beslutning uten barn og uten eksperiment slettes", async () => {
    await seedTree({ decisionAge: 400 * DAY });
    const result = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 365 });
    expect(result.decisions_deleted).toBe(1);
    expect(result.actions_deleted).toBe(0);
    expect(result.observations_deleted).toBe(0);
    expect(result.experiments_deleted).toBe(0);
    expect((await rowCounts(TENANT_A, "business")).outcome_ledger_decisions).toBe(0);
  });

  it.each([
    ["en ung handling", { decisionAge: 100 * DAY, actionAges: [100 * DAY, 5 * DAY], observationAges: [100 * DAY] }],
    ["en ung observasjon", { decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY, 5 * DAY] }],
    ["en ung beslutning", { decisionAge: 5 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY] }]
  ] as const)("den YNGSTE raden bestemmer: et tre med %s beholdes helt (og eksperimentet med det)", async (_label, spec) => {
    const tree = await seedTree({ ...spec, experimentAge: 100 * DAY });
    const before = await rowCounts(TENANT_A, "business");
    const result = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(result).toEqual({ tenant_id: TENANT_A, decisions_deleted: 0, actions_deleted: 0, observations_deleted: 0, experiments_deleted: 0, more_pending: false });
    expect(await rowCounts(TENANT_A, "business")).toEqual(before);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).toEqual([tree.decision]);
    expect(await ids("outcome_ledger_experiments", TENANT_A, "business")).toEqual([tree.experiment]);
  });

  it("eksperimenter: et gammelt uten beslutning slettes, et gammelt MED beslutning og et ungt uten beslutning beholdes", async () => {
    const withDecision = await seedTree({ decisionAge: 5 * DAY, experimentAge: 100 * DAY });
    const oldAlone = await mustInsert(seeder, "outcome_ledger_experiments", experimentRow({ ...base(TENANT_A, "business"), recorded_at: ago(100 * DAY), registered_at: ago(101 * DAY) }));
    const youngAlone = await mustInsert(seeder, "outcome_ledger_experiments", experimentRow({ ...base(TENANT_A, "business"), recorded_at: ago(5 * DAY), registered_at: ago(6 * DAY) }));
    const result = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(result.experiments_deleted).toBe(1);
    expect(result.decisions_deleted).toBe(0);
    const left = await ids("outcome_ledger_experiments", TENANT_A, "business");
    expect(left).toEqual([withDecision.experiment, youngAlone].sort());
    expect(left).not.toContain(oldAlone);
  });

  it("grensen regnes fra DB-klokka: en time innenfor beholdes, en time utenfor slettes (og samme tre kan ligge på begge sider av en annen grense)", async () => {
    const inside = await seedTree({ decisionAge: 30 * DAY - HOUR });
    const outside = await seedTree({ decisionAge: 30 * DAY + HOUR });
    const result = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(result.decisions_deleted).toBe(1);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).toEqual([inside.decision]);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).not.toContain(outside.decision);
    // Samme data med en lengre grense: ingenting er gammelt nok.
    const keepAll = await seedTree({ decisionAge: 100 * DAY });
    expect((await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 365 })).decisions_deleted).toBe(0);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).toContain(keepAll.decision);
    // ... og med en kortere grense (99 dager) er det gammelt nok.
    expect((await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 99 })).decisions_deleted).toBe(1);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).toEqual([inside.decision]);
  });

  it("er idempotent: en ny kjøring sletter ingenting, melder ikke mer å gjøre og skriver ingen ny revisjonsrad", async () => {
    await seedTree({ decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY], experimentAge: 100 * DAY });
    await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    const auditAfterFirst = (await retentionAudit(TENANT_A)).length;
    const second = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(second).toEqual({ tenant_id: TENANT_A, decisions_deleted: 0, actions_deleted: 0, observations_deleted: 0, experiments_deleted: 0, more_pending: false });
    expect((await retentionAudit(TENANT_A)).length).toBe(auditAfterFirst);
  });
});

describe("WP-EV11 oppbevaring: biter, rom og tenanter", () => {
  it("chunk_size og max_chunks begrenser en kjøring (more_pending), og en ny kjøring fullfører jobben", async () => {
    for (let i = 0; i < 5; i += 1) await seedTree({ decisionAge: 100 * DAY + i * HOUR, actionAges: [100 * DAY], observationAges: [100 * DAY] });
    const first = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30, chunk_size: 2, max_chunks: 1 });
    expect(first.decisions_deleted).toBe(2);
    expect(first.actions_deleted).toBe(2);
    expect(first.observations_deleted).toBe(2);
    expect(first.more_pending).toBe(true);
    expect((await rowCounts(TENANT_A, "business")).outcome_ledger_decisions).toBe(3);
    const second = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30, chunk_size: 2, max_chunks: 5 });
    expect(second.decisions_deleted).toBe(3);
    expect(second.more_pending).toBe(false);
    expect(await rowCounts(TENANT_A, "business")).toEqual({ outcome_ledger_observations: 0, outcome_ledger_actions: 0, outcome_ledger_decisions: 0, outcome_ledger_experiments: 0 });
  });

  it("når taket på biter nås akkurat idet siste bit er tatt, sier den forsiktig at det kan være mer; neste kjøring bekrefter at det ikke er det", async () => {
    for (let i = 0; i < 4; i += 1) await seedTree({ decisionAge: 100 * DAY + i * HOUR });
    const first = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30, chunk_size: 2, max_chunks: 2 });
    expect(first.decisions_deleted).toBe(4);
    expect(first.more_pending).toBe(true);
    const second = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30, chunk_size: 2, max_chunks: 2 });
    expect(second.decisions_deleted).toBe(0);
    expect(second.more_pending).toBe(false);
  });

  it("alle lærbare rom feies for tenanten, og en annen tenant røres ikke", async () => {
    for (const space of OUTCOME_LEARNABLE_SPACES) await seedTree({ tenant: TENANT_A, space, decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY], experimentAge: 100 * DAY });
    const other = await seedTree({ tenant: TENANT_B, space: "business", decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY], experimentAge: 100 * DAY });
    const result = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(result.decisions_deleted).toBe(OUTCOME_LEARNABLE_SPACES.length);
    expect(result.actions_deleted).toBe(OUTCOME_LEARNABLE_SPACES.length);
    expect(result.observations_deleted).toBe(OUTCOME_LEARNABLE_SPACES.length);
    expect(result.experiments_deleted).toBe(OUTCOME_LEARNABLE_SPACES.length);
    for (const space of OUTCOME_LEARNABLE_SPACES) {
      expect(await rowCounts(TENANT_A, space), `rom ${space}`).toEqual({ outcome_ledger_observations: 0, outcome_ledger_actions: 0, outcome_ledger_decisions: 0, outcome_ledger_experiments: 0 });
    }
    expect(await rowCounts(TENANT_B, "business")).toEqual({ outcome_ledger_observations: 1, outcome_ledger_actions: 1, outcome_ledger_decisions: 1, outcome_ledger_experiments: 1 });
    expect(await ids("outcome_ledger_decisions", TENANT_B, "business")).toEqual([other.decision]);
    // Og motsatt vei: tenant B sin kjøring rører aldri A (her er alt allerede borte; nye rader i A overlever).
    const fresh = await seedTree({ tenant: TENANT_A, space: "project", decisionAge: 100 * DAY });
    const resultB = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_B, retention_days: 30 });
    expect(resultB.decisions_deleted).toBe(1);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "project")).toEqual([fresh.decision]);
  });

  it("helse- og gjesterom feies aldri (ingen rader finnes der, og jobben spør ikke etter dem)", async () => {
    for (const space of ["health", "guest"]) {
      const r = await db.adminPool.query("SELECT 1 FROM outcome_ledger_decisions WHERE memory_space_id = $1", [space]);
      expect(r.rowCount).toBe(0);
    }
    expect((OUTCOME_LEARNABLE_SPACES as readonly string[]).includes("health")).toBe(false);
    expect((OUTCOME_LEARNABLE_SPACES as readonly string[]).includes("guest")).toBe(false);
  });

  it("en feil i ett rom stopper ikke de andre: alle rom forsøkes, og første feil kastes til slutt som en lukket årsak", async () => {
    for (const space of OUTCOME_LEARNABLE_SPACES) await seedTree({ tenant: TENANT_A, space, decisionAge: 100 * DAY });
    let calls = 0;
    // Hvert rom bruker to tilkoblinger når det ikke er mer å slette (beslutninger, så eksperimenter); kall nr. 3 er det andre rommets første.
    const failing = new Proxy(db.appPool, {
      get(target, prop) {
        if (prop === "connect") {
          return (...args: unknown[]) => {
            calls += 1;
            if (calls === 3) return Promise.reject(Object.assign(new Error("simulated connection failure"), { code: "ECONNREFUSED" }));
            return (target.connect as unknown as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    const failedSpace = OUTCOME_LEARNABLE_SPACES[1] as string;
    const thrown = await runOutcomeRetention(failing, { tenant_id: TENANT_A, retention_days: 30 }).then(() => null, (e: unknown) => e);
    expect(thrown).toBeInstanceOf(OutcomeLedgerError);
    expect((thrown as OutcomeLedgerError).reason).toBe("ledger_unavailable");
    expect(String((thrown as OutcomeLedgerError).message)).not.toContain("simulated");
    for (const space of OUTCOME_LEARNABLE_SPACES) {
      const left = (await rowCounts(TENANT_A, space)).outcome_ledger_decisions;
      expect(left, `rom ${space}`).toBe(space === failedSpace ? 1 : 0);
    }
    // Neste kjøring (uten feil) tar det som ble igjen.
    const retry = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(retry.decisions_deleted).toBe(1);
  });
});

/**
 * F-A9: en annen skriver kan committe en FERSK rad på en utløpt beslutning i vinduet mellom utvelgelsen av utløpte beslutninger og slettingen. Pool-proxyen kjører `inject` (på en egen tilkobling, som en ekte samtidig skriver) rett etter at
 * utvelgelsen har svart og før oppbevaringen sletter. `fired()` viser at vinduet faktisk ble åpnet (en test som aldri utløser vinduet beviser ingenting).
 */
function racingPool(inject: () => Promise<void>): { readonly pool: pg.Pool; readonly fired: () => number } {
  let fired = 0;
  const bound = (target: object, prop: string | symbol): unknown => {
    const value = Reflect.get(target, prop, target) as unknown;
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
  };
  const wrap = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop !== "query") return bound(target, prop);
        return async (...args: unknown[]) => {
          const result = await (target.query as unknown as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (fired === 0 && typeof args[0] === "string" && args[0].includes("SELECT d.id FROM outcome_ledger_decisions d") && Array.isArray(args[1]) && args[1][1] === "business") {
            fired += 1;
            await inject();
          }
          return result;
        };
      }
    });
  const pool = new Proxy(db.appPool, {
    get(target, prop) {
      if (prop !== "connect") return bound(target, prop);
      return async () => wrap(await target.connect());
    }
  });
  return { pool, fired: () => fired };
}

describe("WP-EV11 oppbevaring: en samtidig skriver rekker inn mellom utvelgelsen og slettingen (F-A9)", () => {
  it.each([
    ["en fersk observasjon (akkurat nå)", "observation", 0, false],
    ["en ung observasjon (innenfor grensen, men eldre enn jobbens start)", "observation", 5 * DAY, false],
    ["en ung handling (innenfor grensen, men eldre enn jobbens start)", "action", 5 * DAY, false],
    ["en fersk handling (akkurat nå)", "action", 0, false],
    ["en fersk observasjon som ERSTATTER en gammel", "observation", 0, true]
  ] as const)("%s slettes aldri: bitten rulles tilbake som dokumentert, treet og den ferske raden består, og neste kjøring tar resten", async (_label, kind, age, supersedes) => {
    const raced = await seedTree({ decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY], experimentAge: 100 * DAY });
    const other = await seedTree({ decisionAge: 100 * DAY + HOUR, actionAges: [100 * DAY], observationAges: [100 * DAY] });
    const scope = base(TENANT_A, "business");
    let freshId = "";
    const { pool, fired } = racingPool(async () => {
      freshId =
        kind === "action"
          ? await mustInsert(seeder, "outcome_ledger_actions", actionRow(raced.decision, { ...scope, recorded_at: ago(age) }))
          : await mustInsert(seeder, "outcome_ledger_observations", observationRow(raced.decision, raced.experiment, "variant_b", { ...scope, recorded_at: ago(age), ...(supersedes ? { supersedes: raced.observations[0] } : {}) }));
    });
    const freshTable = kind === "action" ? "outcome_ledger_actions" : "outcome_ledger_observations";
    const auditBefore = (await retentionAudit(TENANT_A)).length;
    const thrown = await runOutcomeRetention(pool, { tenant_id: TENANT_A, retention_days: 30 }).then(() => null, (e: unknown) => e);
    expect(fired()).toBe(1);
    expect(freshId).not.toBe("");
    expect(thrown).toBeInstanceOf(OutcomeLedgerError);
    expect((thrown as OutcomeLedgerError).reason).toBe("parent_not_found");
    // Den ferske raden lever, og HELE bitten er rullet tilbake: begge trærne er intakte og ingen revisjonsrad er skrevet.
    expect(await ids(freshTable, TENANT_A, "business")).toContain(freshId);
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).toEqual([raced.decision, other.decision].sort());
    expect(await rowCounts(TENANT_A, "business")).toEqual({ outcome_ledger_observations: kind === "action" ? 2 : 3, outcome_ledger_actions: kind === "action" ? 3 : 2, outcome_ledger_decisions: 2, outcome_ledger_experiments: 1 });
    expect((await retentionAudit(TENANT_A)).length).toBe(auditBefore);
    // Neste kjøring (uten samtidig skriver) tar det andre treet, men aldri treet med den ferske raden eller eksperimentet det peker på.
    const second = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(second).toEqual({ tenant_id: TENANT_A, decisions_deleted: 1, actions_deleted: 1, observations_deleted: 1, experiments_deleted: 0, more_pending: false });
    expect(await ids("outcome_ledger_decisions", TENANT_A, "business")).toEqual([raced.decision]);
    expect(await ids(freshTable, TENANT_A, "business")).toContain(freshId);
    expect(await rowCounts(TENANT_A, "business")).toEqual({ outcome_ledger_observations: kind === "action" ? 1 : 2, outcome_ledger_actions: kind === "action" ? 2 : 1, outcome_ledger_decisions: 1, outcome_ledger_experiments: 1 });
  });

  it("uten samtidig skriver gjør proxyen ingen forskjell (kontroll av testverktøyet): treet slettes helt", async () => {
    await seedTree({ decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY] });
    const { pool, fired } = racingPool(async () => undefined);
    const result = await runOutcomeRetention(pool, { tenant_id: TENANT_A, retention_days: 30 });
    expect(fired()).toBe(1);
    expect(result).toMatchObject({ decisions_deleted: 1, actions_deleted: 1, observations_deleted: 1 });
  });
});

describe("WP-EV11 oppbevaring: revisjon og parametere", () => {
  it("hver bit som slettet noe skriver en systemrevisjon med kun tall (aldri ID-er eller innhold), i samme transaksjon som slettingen", async () => {
    await seedTree({ decisionAge: 100 * DAY, actionAges: [100 * DAY], observationAges: [100 * DAY, 100 * DAY - HOUR], experimentAge: 100 * DAY });
    await seedTree({ tenant: TENANT_B, decisionAge: 100 * DAY });
    // Revisjon kan ikke slettes (append-only), så rader fra tidligere tester ligger der: les kun det denne kjøringen la til.
    const beforeA = (await retentionAudit(TENANT_A)).length;
    const beforeB = (await retentionAudit(TENANT_B)).length;
    await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    const rows = (await retentionAudit(TENANT_A)).slice(beforeA);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.person_id).toBe("system");
      expect(row.actor_kind).toBe("system");
      expect(row.decision).toBe("allowed");
      expect(row.capability_class).toBe("A");
      expect(JSON.stringify(row.payload)).not.toMatch(/\b(odc|oac|oob|oex)_[0-9a-f]{32}\b/);
      expect(row.payload["memory_space_id"]).toBe("business");
      expect(row.payload["retention_days"]).toBe(30);
    }
    expect(rows.map((r) => Object.keys(r.payload).sort())).toEqual([["actions", "decisions", "memory_space_id", "observations", "retention_days"], ["experiments", "memory_space_id", "retention_days"]]);
    expect(rows[0]?.payload).toMatchObject({ decisions: 1, actions: 1, observations: 2 });
    expect(rows[1]?.payload).toMatchObject({ experiments: 1 });
    // En kjøring for A skriver aldri revisjon på B.
    expect((await retentionAudit(TENANT_B)).length).toBe(beforeB);
  });

  it("en kjøring uten noe å slette skriver ingen revisjon", async () => {
    await seedTree({ decisionAge: 5 * DAY });
    const before = (await retentionAudit(TENANT_A)).length;
    await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 });
    expect((await retentionAudit(TENANT_A)).length).toBe(before);
  });

  it.each([
    ["for få dager", { retention_days: 29 }],
    ["for mange dager", { retention_days: 3651 }],
    ["brøk som dager", { retention_days: 30.5 }],
    ["NaN som dager", { retention_days: Number.NaN }],
    ["uendelig som dager", { retention_days: Number.POSITIVE_INFINITY }],
    ["tekst som dager", { retention_days: "30" as unknown as number }],
    ["bitstørrelse 0", { retention_days: 30, chunk_size: 0 }],
    ["for stor bitstørrelse", { retention_days: 30, chunk_size: 5001 }],
    ["brøk som bitstørrelse", { retention_days: 30, chunk_size: 1.5 }],
    ["0 biter", { retention_days: 30, max_chunks: 0 }],
    ["for mange biter", { retention_days: 30, max_chunks: 10_001 }],
    ["brøk som biter", { retention_days: 30, max_chunks: 2.5 }]
  ] as const)("ugyldig parameter (%s) avvises som invalid_input FØR noe slettes", async (_label, options) => {
    await seedTree({ decisionAge: 400 * DAY, experimentAge: 400 * DAY });
    const before = await rowCounts(TENANT_A, "business");
    const thrown = await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, ...options }).then(() => null, (e: unknown) => e);
    expect(thrown).toBeInstanceOf(OutcomeLedgerError);
    expect((thrown as OutcomeLedgerError).reason).toBe("invalid_input");
    expect(await rowCounts(TENANT_A, "business")).toEqual(before);
  });

  it("de laveste og høyeste lovlige grensene (30 og 3650 dager) godtas", async () => {
    await seedTree({ decisionAge: 4000 * DAY });
    await seedTree({ decisionAge: 31 * DAY });
    expect((await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 3650 })).decisions_deleted).toBe(1);
    expect((await runOutcomeRetention(db.appPool, { tenant_id: TENANT_A, retention_days: 30 })).decisions_deleted).toBe(1);
  });

  it("kilden regner grensen fra DB-klokka og aldri fra applikasjonens klokke", () => {
    const source = readFileSync(new URL("../src/retention.ts", import.meta.url), "utf8");
    expect(source).toContain("now() - ($3::int * interval '1 day')");
    expect(source).not.toMatch(/new Date\(|Date\.now/);
  });
});
