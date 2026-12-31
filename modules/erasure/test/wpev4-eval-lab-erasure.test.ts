/**
 * WP-EV4 (migrasjon 287): evalueringslaben slettes av de ekte sletteomfangene (minnerom, person, tenant), forhåndsvisningen teller det samme som slettes, og andre rom, personer og tenanter røres ikke.
 * Radene lages gjennom laben selv (ekte tjeneste, ekte ModelGateway, spion-modeller).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
// Relative importer (bare testfiler): samme presedens som finance-spend-erasure.test.ts, uten ny pakkeavhengighet.
import { seedTenant, startEvalDb, type EvalDb } from "../../eval-lab/test/support/db.ts";
import { actorFor, makeLab, requestId, type Lab } from "../../eval-lab/test/support/harness.ts";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

const TABLES = ["eval_task_versions", "eval_suite_versions", "eval_runs", "eval_results", "eval_labels", "eval_comparisons", "eval_spend", "eval_budget_settings"] as const;
const OWNER = "owner-ev4";

let db: EvalDb;
beforeAll(async () => {
  db = await startEvalDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** En komplett historikk i ett rom: oppgaver, budsjett, to kjøringer, blind sammenligning, dom og vurdering. */
async function populate(lab: Lab, tenant: string, space: string, person: string): Promise<void> {
  const actor = actorFor(tenant, space, person);
  await lab.service.createTask(actor, { task_key: "maskin", category: "reasoning", prompt: "Si ordet alfa", checks: [{ kind: "contains", value: "alfa" }], reference_answer: "alfa" });
  await lab.service.createTask(actor, { task_key: "menneske", category: "personality", prompt: "Si noe hyggelig om regnet" });
  await lab.service.setBudget(actor, { per_run_nok: 10, per_day_nok: 100 });
  const current = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
  const candidate = await lab.service.runSuite(actor, { request_id: requestId(), provider: "ollama" });
  const view = await lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external" });
  await lab.service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: view.pairs.map((p) => ({ task_key: p.task_key, preferred: "tie" as const })) });
  await lab.service.recordLabel(actor, { kind: "assessment", run_id: current.run_id, task_key: "menneske", score: 1 });
}

/** Antall rader per tabell for (tenant, rom), alle aktører. */
async function counts(tenant: string, space: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TABLES) {
    out[table] = Number((await db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1 AND memory_space_id = $2`, [tenant, space])).rows[0]!.n);
  }
  return out;
}
const total = (c: Record<string, number>): number => Object.values(c).reduce((a, b) => a + b, 0);

async function erase(tenant: string, scope: ErasureScope): Promise<Record<string, number>> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [tenant] } });
  const service = new ErasureService(db.appPool, policy, new LocalHashEmbedding());
  const identity: IdentityContext = { person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-ev4", channel: "api", auth_strength: "active" };
  const preview = await service.previewErasure(scope);
  const result = await service.executeErasure({ scope, requestId: `erase-${randomUUID()}`, identity, expectedCounts: preview.affected });
  expect(result).toMatchObject({ status: "completed" });
  return result.record_counts;
}

describe("sletting av evalueringslaben", () => {
  it("minnerom: alle åtte tabellene for rommet slettes (samme antall som forhåndsvist); andre rom og andre tenanter står", async () => {
    const tenant = "ev4-erase-room";
    const other = "ev4-erase-other";
    await seedTenant(db.adminPool, tenant);
    await seedTenant(db.adminPool, other);
    const lab = makeLab(db);
    await populate(lab, tenant, "business", OWNER);
    await populate(lab, tenant, "personal", OWNER);
    await populate(lab, other, "business", OWNER);
    const before = await counts(tenant, "business");
    for (const table of TABLES) expect(before[table], table).toBeGreaterThan(0);
    const keep = [await counts(tenant, "personal"), await counts(other, "business")];
    const deleted = await erase(tenant, { type: "memory_space", tenant_id: tenant, memory_space_id: "business" });
    for (const table of TABLES) expect(deleted[table], table).toBe(before[table]);
    expect(total(await counts(tenant, "business"))).toBe(0);
    expect([await counts(tenant, "personal"), await counts(other, "business")]).toEqual(keep);
  });

  it("person: personens rader slettes i alle rom, andres historikk står; tenant: alt i tenanten slettes", async () => {
    const tenant = "ev4-erase-person";
    const other = "ev4-erase-person-other";
    await seedTenant(db.adminPool, tenant);
    await seedTenant(db.adminPool, other);
    const lab = makeLab(db);
    await populate(lab, tenant, "business", OWNER);
    await populate(lab, tenant, "personal", OWNER);
    await populate(lab, tenant, "project", "annen-person");
    await populate(lab, other, "business", OWNER);
    const kept = [await counts(tenant, "project"), await counts(other, "business")];
    const expected = total(await counts(tenant, "business")) + total(await counts(tenant, "personal"));
    const deleted = await erase(tenant, { type: "person", tenant_id: tenant, person_id: OWNER });
    expect(TABLES.reduce((sum, t) => sum + (deleted[t] ?? 0), 0)).toBe(expected);
    expect(total(await counts(tenant, "business")) + total(await counts(tenant, "personal"))).toBe(0);
    expect([await counts(tenant, "project"), await counts(other, "business")]).toEqual(kept);

    await erase(tenant, { type: "tenant", tenant_id: tenant });
    expect(total(await counts(tenant, "project"))).toBe(0);
    expect(await counts(other, "business")).toEqual(kept[1]);
  });

  it("person: en annen persons kjøring over en suite med personens oppgaver følger med (ingen dinglende henvisninger)", async () => {
    const tenant = "ev4-erase-mixed";
    await seedTenant(db.adminPool, tenant);
    const lab = makeLab(db);
    const owner = actorFor(tenant, "business", OWNER);
    const colleague = actorFor(tenant, "business", "annen-person");
    await lab.service.createTask(owner, { task_key: "eiers", category: "reasoning", prompt: "Si ordet alfa" });
    await lab.service.createTask(colleague, { task_key: "kollegas", category: "reasoning", prompt: "Si ordet beta" });
    const run = await lab.service.runSuite(colleague, { request_id: requestId(), provider: "local_llm" });
    const deleted = await erase(tenant, { type: "person", tenant_id: tenant, person_id: OWNER });
    expect(deleted["eval_runs"]).toBe(1);
    expect(deleted["eval_results"]).toBe(2);
    await expect(lab.service.getReport(colleague, { run_id: run.run_id })).rejects.toMatchObject({ code: "run_not_found" });
    const left = await counts(tenant, "business");
    expect(left["eval_task_versions"]).toBe(1);
    expect(left["eval_suite_versions"]).toBe(0);
    expect((await lab.service.listTasks(colleague, {})).tasks).toEqual([]);
  });

  it("minnerom med det NYESTE taket: eldre tak i andre rom forsvinner også (et strammere tak vekker aldri et eldre, høyere)", async () => {
    const tenant = "ev4-erase-cap";
    const other = "ev4-erase-cap-other";
    await seedTenant(db.adminPool, tenant);
    await seedTenant(db.adminPool, other);
    const lab = makeLab(db);
    const business = actorFor(tenant, "business", OWNER);
    const personal = actorFor(tenant, "personal", OWNER);
    await lab.service.setBudget(business, { per_run_nok: 100, per_day_nok: 1000 });
    await lab.service.setBudget(personal, { per_run_nok: 1, per_day_nok: 1 });
    await lab.service.setBudget(actorFor(other, "business", OWNER), { per_run_nok: 5, per_day_nok: 5 });
    const deleted = await erase(tenant, { type: "memory_space", tenant_id: tenant, memory_space_id: "personal" });
    expect(deleted["eval_budget_settings"]).toBe(2);
    expect(await lab.service.getBudget(business)).toMatchObject({ configured: false });
    expect(await lab.service.getBudget(actorFor(other, "business", OWNER))).toMatchObject({ configured: true, per_run_nok: 5 });
  });

  it("minnerom uten det nyeste taket: taket i de andre rommene står", async () => {
    const tenant = "ev4-erase-cap-old";
    await seedTenant(db.adminPool, tenant);
    const lab = makeLab(db);
    await lab.service.setBudget(actorFor(tenant, "personal", OWNER), { per_run_nok: 100, per_day_nok: 1000 });
    const business = actorFor(tenant, "business", OWNER);
    await lab.service.setBudget(business, { per_run_nok: 1, per_day_nok: 1 });
    const deleted = await erase(tenant, { type: "memory_space", tenant_id: tenant, memory_space_id: "personal" });
    expect(deleted["eval_budget_settings"]).toBe(1);
    expect(await lab.service.getBudget(business)).toMatchObject({ configured: true, per_run_nok: 1 });
  });

  it("samtaleomfang rører ikke laben (radene er eierens egne, uttrykkelige handlinger)", async () => {
    const tenant = "ev4-erase-conv";
    await seedTenant(db.adminPool, tenant);
    const lab = makeLab(db);
    await populate(lab, tenant, "business", OWNER);
    const before = await counts(tenant, "business");
    const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [tenant] } });
    const preview = await new ErasureService(db.appPool, policy, new LocalHashEmbedding()).previewErasure({ type: "conversation", tenant_id: tenant, session_id: "sess-ev4" });
    expect(TABLES.filter((t) => (preview.affected[t] ?? 0) > 0)).toEqual([]);
    expect(await counts(tenant, "business")).toEqual(before);
  });
});
