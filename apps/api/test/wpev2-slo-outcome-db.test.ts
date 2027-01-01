import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scheduledRunCorrelation } from "@jarvis/contracts";
import { PgOutcomeLedgerReader, SUCCESS_OUTCOME_CAP } from "@jarvis/outcome-ledger";
import { OutcomeRecorder } from "@jarvis/outcome-ledger/writer";
import { copyObservation, seedOutcomeObservation } from "../../../modules/outcome-ledger/test/support/raw.ts";
import { projectTenant, type ProjectorDeps } from "../src/outcome-ledger-projector.ts";
import { createSloReportProvider } from "../src/slo-source.ts";
import { addTenant, growthServices, seedExperiment, startEv11Db, type GrowthServices, type H0Db } from "./support/wpev11-db.ts";

/**
 * WP-EV2: kost per vellykket utfall mot den EKTE produsenten (EV-11-projektoren) og leseporten. Projektoren fører hvert utfall med sveipets egen task_id, så kostnaden kan ikke kobles til arbeidet: det sies, og utfallene telles
 * hver for seg (aldri som én oppgave). Lesetaket avkortes aldri stille.
 */
let db: H0Db;
let services: GrowthServices;
let deps: ProjectorDeps;
let reader: PgOutcomeLedgerReader;
const CONTROL = { impressions: 2000, clicks: 100 } as const;
const STRONG = { impressions: 2000, clicks: 160 } as const;

beforeAll(async () => {
  db = await startEv11Db("wpev2out");
  services = growthServices(db.appPool, db.adminPool);
  reader = new PgOutcomeLedgerReader(db.appPool);
  deps = { pool: db.appPool, recorder: new OutcomeRecorder(db.appPool, { source: "growth_experiment_projector" }), reader };
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const window = (): [Date, Date] => [new Date(Date.now() - 7 * 86_400_000), new Date(Date.now() + 60_000)];

describe("kost per vellykket utfall med den ekte produsenten", () => {
  it("tre utfall fra sveipet telles som tre uten kostnadsføring, og rapporten sier at målet ikke kan vurderes ennå", async () => {
    const tenant = await addTenant(db.adminPool, "tenant-wpev2-outcome");
    for (const tag of ["w1", "w2", "w3"]) await seedExperiment(services, tenant, { tag, control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    const run = scheduledRunCorrelation("evolution-outcome-ledger-sweep", "2026-12-30", 1);
    await projectTenant(deps, tenant, { task_id: run.task_id, session_id: run.trace_id }, { retention_days: 365 });
    // Arbeidet bak utfallene har kostnad, men utfallene bærer sveipets task_id, aldri arbeidets.
    for (const tag of ["w1", "w2", "w3"]) await db.adminPool.query("INSERT INTO cost_events (tenant_id, task_id, kind, amount_ore, purpose, success) VALUES ($1,$2,'model',1000,'PLAN',true)", [tenant, `task-ev11-${tag}`]);
    const ids = await reader.successOutcomeTaskIds({ tenant_id: tenant, memory_space_id: "business" }, ...window());
    expect(ids).toEqual({ task_ids: [run.task_id, run.task_id, run.task_id], truncated: false });

    const report = await createSloReportProvider(db.appPool, tenant, { extended: { outcomes: reader } })();
    expect(report.not_measured).toContain("Kost per vellykket utfall: 3 vellykkede utfall uten kostnadsføring er holdt utenfor");
    expect(report.not_measured).toContain("Kost per vellykket utfall: kan ikke vurderes ennå: ingen vellykkede utfall har kostnadsføring, og dagens produsent fører utfallssveipets task_id i stedet for arbeidsoppgavens");
    expect(report.drift?.insufficient).toContain("outcome:cost");
    expect(report.drift?.findings.filter((f) => f.series === "outcome:cost")).toEqual([]);
  }, 120_000);

  it("lesetaket: nøyaktig taket er komplett, ett utfall over gir truncated (aldri en stille avkorting)", async () => {
    const tenant = await addTenant(db.adminPool, "tenant-wpev2-cap");
    const scope = { tenant_id: tenant, memory_space_id: "business" as const };
    const client = await db.adminPool.connect();
    try {
      await client.query("SET session_replication_role = 'replica'");
      const made = await seedOutcomeObservation(client, { tenant, space: "business", task_id: "cap-0", recorded_at: new Date(Date.now() - 60_000).toISOString() });
      await copyObservation(client, made.observation, SUCCESS_OUTCOME_CAP - 1);
      const full = await reader.successOutcomeTaskIds(scope, ...window());
      expect([full.task_ids.length, full.truncated]).toEqual([SUCCESS_OUTCOME_CAP, false]);
      await seedOutcomeObservation(client, { tenant, space: "business", task_id: "cap-1", recorded_at: new Date(Date.now() - 60_000).toISOString() });
      const over = await reader.successOutcomeTaskIds(scope, ...window());
      expect([over.task_ids.length, over.truncated]).toEqual([SUCCESS_OUTCOME_CAP, true]);
    } finally {
      await client.query("SET session_replication_role = 'origin'");
      client.release();
    }
  }, 120_000);
});
