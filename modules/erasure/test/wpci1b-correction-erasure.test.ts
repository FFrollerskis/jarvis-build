import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ErasureService, type ErasureScope } from "@jarvis/erasure";
import { experienceIdFor, experienceStats, purgeExpiredExperiences, retentionWindows, runExperienceProjection } from "@jarvis/learning";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { appendCorrection, freshTenant, insertSignal, insertSituation, insertTask, insertToolExecution, startCiDb, testPorts, type CiDb } from "../../learning/test/support/ci-db.ts";

/**
 * WP-CI1b: eierrettelsen ligger i `events` (append-only, aldri slettemål) og bærer kun referanser. Det avledede (`ci_session_deltas`) skal likevel aldri overleve slettingen av det rettelsen peker på,
 * heller ikke når eieren (ikke den slettede) er hendelsens person og prosjektoren ennå ikke hadde lest den. Ekte `ErasureService` mot ekte Postgres.
 */
let db: CiDb;
const windows = retentionWindows();

beforeAll(async () => {
  db = await startCiDb("ci1ber");
}, 300_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const project = (tenant: string) => runExperienceProjection({ pool: db.app, tenantId: tenant, ports: testPorts(), windows });

const service = (owner: string, tenants: string[]): ErasureService =>
  new ErasureService(db.app, new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(),
    authority: { owner_person_id: owner, owner_tenants: tenants }
  }), new LocalHashEmbedding());

const identity = (tenant: string, person: string): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-ci1b", channel: "api", auth_strength: "active"
});

/** Eieren (O) retter en erfaring som tilhører et annet medlem (M). Prosjektoren har fanget erfaringen, men IKKE lest rettelsen ennå. */
async function ownerCorrectsMember(): Promise<{ tenant: string; owner: string; member: string; experience: string }> {
  const { tenant, person: owner } = await freshTenant(db.admin);
  const member = `ci1b-m-${randomUUID()}`;
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'M')", [member]);
  await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [member, tenant]);
  const task = await insertTask(db.admin, { tenant, person: member });
  const key = await insertToolExecution(db.admin, { tenant, person: member, taskId: task });
  await project(tenant);
  const experience = experienceIdFor(tenant, "tool_executions", key);
  await appendCorrection(db.app, { tenant, person: owner, space: "business", experienceRef: { kind: "experience", id: experience }, taskId: task });
  return { tenant, owner, member, experience };
}

const deltas = async (tenant: string): Promise<number> => ((await db.admin.query("SELECT count(*)::int AS n FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows[0] as { n: number }).n;
const experiences = async (tenant: string): Promise<number> => ((await db.admin.query("SELECT count(*)::int AS n FROM ci_experiences WHERE tenant_id = $1", [tenant])).rows[0] as { n: number }).n;
const spaceOf = async (experience: string): Promise<string> => ((await db.admin.query("SELECT memory_space_id FROM ci_experiences WHERE experience_id = $1", [experience])).rows[0] as { memory_space_id: string }).memory_space_id;

describe("deltaet utløper med erfaringen, så en senere medlemssletting finner ingen rest", () => {
  it("et medlems signalerfaring (30 d) rettet av eieren: oppryddingen fjerner erfaring og delta, og medlemsslettingen etterlater ingen rettelsesrad", async () => {
    const { tenant, person: owner } = await freshTenant(db.admin);
    const member = `ci1b-m-${randomUUID()}`;
    await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'M')", [member]);
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [member, tenant]);
    const situation = await insertSituation(db.admin, { tenant });
    const signal = await insertSignal(db.admin, { tenant, person: member, situationId: situation, stage: "ignore" });
    await project(tenant);
    const experience = experienceIdFor(tenant, "situation_signal_log", signal);
    await appendCorrection(db.app, { tenant, person: owner, space: "home", experienceRef: { kind: "experience", id: experience } });
    expect(await project(tenant)).toMatchObject({ deltas: 1 });

    // 31 dager går (fristene flyttes bakover, med triggerne av i denne ene transaksjonen), så oppryddingen kjører.
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      for (const table of ["ci_experiences", "ci_session_deltas"]) await client.query(`UPDATE ${table} SET retain_until = retain_until - interval '31 days' WHERE tenant_id = $1`, [tenant]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await purgeExpiredExperiences({ pool: db.app, tenantId: tenant, windows, ports: testPorts() });
    expect([await experiences(tenant), await deltas(tenant)]).toEqual([0, 0]);

    const scope: ErasureScope = { type: "person", tenant_id: tenant, person_id: member };
    const erasure = service(owner, [tenant]);
    const preview = await erasure.previewErasure(scope);
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(tenant, owner), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    expect(await deltas(tenant)).toBe(0);
    expect((await experienceStats(db.app, tenant)).corrections).toBe(0);
  });
});

describe("rettelsen overlever aldri slettingen av det den peker på", () => {
  it("kontroll: uten sletting blir rettelsen et delta", async () => {
    const s = await ownerCorrectsMember();
    expect(await project(s.tenant)).toMatchObject({ deltas: 1 });
  });

  it("slettes erfaringens person mellom rettelse og prosjeksjon, fanges rettelsen aldri (eierens hendelse står, append-only)", async () => {
    const s = await ownerCorrectsMember();
    const scope: ErasureScope = { type: "person", tenant_id: s.tenant, person_id: s.member };
    const erasure = service(s.owner, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.owner), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");

    expect(await project(s.tenant)).toMatchObject({ deltas: 0, suppressed: 1 });
    expect(await deltas(s.tenant)).toBe(0);
    // Hendelsesraden beholdes (append-only) og bærer kun referanser: ingen tekst fra erfaringen eller kilden.
    const events = (await db.admin.query("SELECT payload::text AS payload FROM events WHERE tenant_id = $1 AND type = 'CorrectionReceived'", [s.tenant])).rows as Array<{ payload: string }>;
    expect(events).toHaveLength(1);
  });

  it.each([
    ["rommet", async (s: { tenant: string; experience: string }): Promise<ErasureScope> => ({ type: "memory_space", tenant_id: s.tenant, memory_space_id: (await spaceOf(s.experience)) as "business" })],
    ["tenanten", async (s: { tenant: string }): Promise<ErasureScope> => ({ type: "tenant", tenant_id: s.tenant })]
  ])("slettes %s mellom rettelse og prosjeksjon, fanges rettelsen aldri og ingenting avledet blir liggende", async (_name, scopeOf) => {
    const s = await ownerCorrectsMember();
    const scope = await scopeOf(s);
    const erasure = service(s.owner, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.owner), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");

    expect(await project(s.tenant)).toMatchObject({ deltas: 0 });
    expect(await deltas(s.tenant)).toBe(0);
    expect(await experiences(s.tenant)).toBe(0);
    const events = (await db.admin.query("SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND type = 'CorrectionReceived'", [s.tenant])).rows[0] as { n: number };
    expect(events.n).toBe(1);
  });
});
