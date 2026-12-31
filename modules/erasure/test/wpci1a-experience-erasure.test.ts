import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ERASURE_DERIVED_TABLES, ErasureService, buildErasurePlanView, erasureRetainedFor, type ErasureScope } from "@jarvis/erasure";
import { experienceIdFor, forgetExperience, keyDigest, retentionWindows, runExperienceProjection } from "@jarvis/learning";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  appendCorrection, freshTenant, insertSignal, insertSituation, insertTask, insertToolExecution, startCiDb, testPorts, type CiDb
} from "../../learning/test/support/ci-db.ts";

/**
 * WP-CI1a: erfaringsregisteret er AVLEDET av kildene og skal aldri overleve en sletting. Ekte `ErasureService` mot ekte Postgres: minneområde, person og tenant. Antallet forhåndsvisningen viser er det som
 * slettes (ellers stopper utførelsen), andres rader røres ikke, og kilderader fra før slettingen fanges aldri på nytt.
 */
let db: CiDb;
const windows = retentionWindows();
const TABLES = ["ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks"] as const;

beforeAll(async () => {
  db = await startCiDb("ci1aer");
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
  person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-ci1a", channel: "api", auth_strength: "active"
});

const counts = async (tenant: string): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = ((await db.admin.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [tenant])).rows[0] as { n: number }).n;
  return out;
};

const refs = async (tenant: string): Promise<string[]> =>
  ((await db.admin.query("SELECT experience_id FROM ci_experiences WHERE tenant_id = $1 ORDER BY 1", [tenant])).rows as Array<{ experience_id: string }>).map((r) => r.experience_id);

/**
 * Eier (P) og en annen person (Q) i samme tenant. Verktøy og jobb i `business`, signaler i `home`, korreksjon i `personal`. Q ignorerte situasjonen først, P-signalet eskalerte den senere: unnlatelsen står på Qs
 * erfaring, men det senere beviset er Ps.
 */
async function scenario() {
  const { tenant, person: p } = await freshTenant(db.admin);
  const q = `ci1a-q-${randomUUID()}`;
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Q')", [q]);
  await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [q, tenant]);
  const pTask = await insertTask(db.admin, { tenant, person: p });
  const pKey = await insertToolExecution(db.admin, { tenant, person: p, taskId: pTask });
  const qTask = await insertTask(db.admin, { tenant, person: q });
  const qKey = await insertToolExecution(db.admin, { tenant, person: q, taskId: qTask });
  const situation = await insertSituation(db.admin, { tenant });
  const qSignal = await insertSignal(db.admin, { tenant, person: q, situationId: situation, stage: "ignore", recordedDaysAgo: 3 });
  const pSignal = await insertSignal(db.admin, { tenant, person: p, situationId: situation, stage: "escalate", priority: "high", recordedDaysAgo: 1 });
  await project(tenant);
  await appendCorrection(db.app, { tenant, person: p, experienceRef: { kind: "experience", id: experienceIdFor(tenant, "tool_executions", pKey) } });
  await project(tenant);
  return {
    tenant, p, q, pTask, pKey, qKey,
    pExperiences: [experienceIdFor(tenant, "tasks", pTask), experienceIdFor(tenant, "tool_executions", pKey), experienceIdFor(tenant, "situation_signal_log", pSignal)].sort(),
    qExperiences: [experienceIdFor(tenant, "tasks", qTask), experienceIdFor(tenant, "tool_executions", qKey), experienceIdFor(tenant, "situation_signal_log", qSignal)].sort()
  };
}

describe("sletteplanens klassifisering", () => {
  it("alle fire tabellene er avledet data, og merkene står ærlig som beholdt ved person- og områdesletting", () => {
    for (const table of TABLES) expect(ERASURE_DERIVED_TABLES.has(table), table).toBe(true);
    for (const scope of ["person", "memory_space", "conversation"] as const) expect(erasureRetainedFor(scope).flatMap((r) => r.tables), scope).toContain("ci_capture_marks");
    expect(erasureRetainedFor("tenant").flatMap((r) => r.tables)).not.toContain("ci_capture_marks");
    for (const scope of ["person", "memory_space", "tenant"] as const) expect(erasureRetainedFor(scope).flatMap((r) => r.tables), scope).not.toContain("ci_experiences");
  });
});

describe("sletting av en person", () => {
  it("fjerner personens erfaringer og korreksjoner og unnlatelsen der personens signal var beviset; andres erfaringer står; ingenting fanges på nytt", async () => {
    const s = await scenario();
    expect(await counts(s.tenant)).toMatchObject({ ci_experiences: 6, ci_missed_opportunities: 1, ci_session_deltas: 1 });
    const scope: ErasureScope = { type: "person", tenant_id: s.tenant, person_id: s.p };
    const erasure = service(s.p, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected).toMatchObject({ ci_experiences: 3, ci_missed_opportunities: 1, ci_session_deltas: 1 });
    expect(buildErasurePlanView(scope, preview).deleted.find((t) => t.table === "ci_experiences")).toEqual({ table: "ci_experiences", count: 3, class: "derived" });
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.p), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    expect(await refs(s.tenant)).toEqual(s.qExperiences);
    expect(await counts(s.tenant)).toMatchObject({ ci_experiences: 3, ci_missed_opportunities: 0, ci_session_deltas: 0 });
    // En ny skriving i kilden (avklaring) får aldri personens slettede rad tilbake: kilderaden er fra før slettingen.
    await db.admin.query("UPDATE tool_executions SET executed_at = now() + interval '1 second' WHERE tenant_id = $1 AND idempotency_key = $2", [s.tenant, s.pKey]);
    expect(await project(s.tenant)).toMatchObject({ captured: 0 });
    expect(await refs(s.tenant)).toEqual(s.qExperiences);
  });

  it("korreksjoner på personens jobber og erfaringer slettes også når en annen person skrev dem; den andres egne står", async () => {
    const s = await scenario();
    const byOther = (experienceRef: { kind: string; id: string }, extra: { taskId?: string; targetRef?: { kind: string; id: string } } = {}): Promise<string> =>
      appendCorrection(db.app, { tenant: s.tenant, person: s.q, experienceRef, ...extra });
    await byOther({ kind: "session", id: "q-paa-jobben" }, { taskId: s.pTask });
    await byOther({ kind: "experience", id: experienceIdFor(s.tenant, "tool_executions", s.pKey) });
    await byOther({ kind: "session", id: "q-maal" }, { targetRef: { kind: "experience", id: experienceIdFor(s.tenant, "tasks", s.pTask) } });
    await byOther({ kind: "tool_execution", id: s.pKey });
    await byOther({ kind: "task", id: s.pTask });
    await byOther({ kind: "session", id: "q-egen" });
    await project(s.tenant);
    expect(await counts(s.tenant)).toMatchObject({ ci_session_deltas: 7 });
    const scope: ErasureScope = { type: "person", tenant_id: s.tenant, person_id: s.p };
    const erasure = service(s.p, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected).toMatchObject({ ci_session_deltas: 6 });
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.p), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    expect((await db.admin.query("SELECT person_id FROM ci_session_deltas WHERE tenant_id = $1", [s.tenant])).rows).toEqual([{ person_id: s.q }]);
  });

  it("en korreksjon i et annet rom enn erfaringen slettes også når rommet ikke har en `memory_spaces`-rad (egen slettegruppe med eget romsyn)", async () => {
    const s = await scenario();
    // Tenanten har bare rad for `personal` og `business` (slik oppstartsdataene lager dem): hvert annet rom slettes da i sin egen RLS-gruppe, der bare det rommets rader synes.
    await db.admin.query("DELETE FROM memory_spaces WHERE tenant_id = $1 AND space NOT IN ('personal', 'business')", [s.tenant]);
    const inHome = async (person: string): Promise<string> =>
      ((await db.admin.query("SELECT experience_id FROM ci_experiences WHERE tenant_id = $1 AND person_id = $2 AND memory_space_id = 'home'", [s.tenant, person])).rows[0] as { experience_id: string }).experience_id;
    const pAtHome = await inHome(s.p);
    const qAtHome = await inHome(s.q);
    const byOther = (space: string, experienceRef: { kind: string; id: string }, targetRef?: { kind: string; id: string }): Promise<string> =>
      appendCorrection(db.app, { tenant: s.tenant, person: s.q, space, experienceRef, ...(targetRef === undefined ? {} : { targetRef }) });
    await byOther("personal", { kind: "experience", id: pAtHome }); // erfaringen i rommet uten rad
    await byOther("personal", { kind: "session", id: "q-maal" }, { kind: "experience", id: pAtHome });
    await byOther("project", { kind: "experience", id: experienceIdFor(s.tenant, "tool_executions", s.pKey) }); // korreksjonen i rommet uten rad
    await byOther("shared", { kind: "tool_execution", id: s.pKey }); // og på kildens digest
    await byOther("project", { kind: "session", id: "q-egen" });
    await byOther("personal", { kind: "experience", id: qAtHome });
    await project(s.tenant);
    expect(await counts(s.tenant)).toMatchObject({ ci_session_deltas: 7 });
    const scope: ErasureScope = { type: "person", tenant_id: s.tenant, person_id: s.p };
    const erasure = service(s.p, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected).toMatchObject({ ci_session_deltas: 5 });
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.p), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    const left = (await db.admin.query("SELECT prior_ref FROM ci_session_deltas WHERE tenant_id = $1", [s.tenant])).rows.map((r) => (r as { prior_ref: string }).prior_ref);
    expect(left.sort()).toEqual([`experience:${qAtHome}`, `session:${keyDigest("q-egen")}`].sort());
  });

  it("en erfaring som hører til personens jobb slettes også når en annen aktør utførte den", async () => {
    const s = await scenario();
    const key = await insertToolExecution(db.admin, { tenant: s.tenant, person: s.q, taskId: s.pTask });
    await project(s.tenant);
    const acted = experienceIdFor(s.tenant, "tool_executions", key);
    expect(await refs(s.tenant)).toContain(acted);
    const scope: ErasureScope = { type: "person", tenant_id: s.tenant, person_id: s.p };
    const erasure = service(s.p, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected).toMatchObject({ ci_experiences: 4 });
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.p), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    expect(await refs(s.tenant)).toEqual(s.qExperiences);
  });
});

describe("sletting av et minneområde", () => {
  it("fjerner områdets erfaringer og andre områder står; kildene fra før slettingen fanges aldri igjen", async () => {
    const s = await scenario();
    const scope: ErasureScope = { type: "memory_space", tenant_id: s.tenant, memory_space_id: "business" };
    const erasure = service(s.p, [s.tenant]);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected).toMatchObject({ ci_experiences: 4, ci_missed_opportunities: 0, ci_session_deltas: 0 });
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.p), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    // Kun signalerfaringene (home) står igjen.
    const left = (await db.admin.query("SELECT DISTINCT memory_space_id, source_id FROM ci_experiences WHERE tenant_id = $1", [s.tenant])).rows;
    expect(left).toEqual([{ memory_space_id: "home", source_id: "situation_signal_log" }]);
    await db.admin.query("UPDATE tool_executions SET executed_at = now() + interval '1 second' WHERE tenant_id = $1", [s.tenant]);
    expect(await project(s.tenant)).toMatchObject({ captured: 0 });
    expect((await db.admin.query("SELECT 1 FROM ci_experiences WHERE tenant_id = $1 AND memory_space_id = 'business'", [s.tenant])).rows).toHaveLength(0);
  });
});

describe("sletting av en tenant", () => {
  it("fjerner alle erfaringsradene, også «glemt»-merkene, uten å røre andre tenanter", async () => {
    const s = await scenario();
    const other = await scenario();
    const otherBefore = await counts(other.tenant);
    await forgetExperience({ pool: db.app, tenantId: s.tenant, ports: testPorts() }, s.qExperiences[0]!, s.p);
    const scope: ErasureScope = { type: "tenant", tenant_id: s.tenant };
    const erasure = service(s.p, [s.tenant, other.tenant]);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected["ci_capture_marks"]).toBeGreaterThan(5);
    const result = await erasure.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(s.tenant, s.p), expectedCounts: preview.affected });
    expect(result.status, result.error).toBe("completed");
    expect(await counts(s.tenant)).toEqual({ ci_experiences: 0, ci_missed_opportunities: 0, ci_session_deltas: 0, ci_capture_marks: 0 });
    expect(await counts(other.tenant)).toEqual(otherBefore);
    await project(s.tenant);
    expect((await counts(s.tenant))["ci_experiences"]).toBe(0);
  });
});
