import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SecurityEvent } from "@jarvis/contracts";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "../../../modules/core/test/support/dx1-db.ts";
import { startMcSecurityEvents, type McSecurityEventsRuntime } from "../src/mc-security-events.ts";

/**
 * WP-MC13a fiks-runde 1 (review B S08): systemtenanten som oppstarten får (`platformTenantId`, i `main.ts` eierens tenant) når RECORDEREN, ikke bare konstruktøren: en plattformhendelse bundet til den lagres der med `scope = platform`, en annen tenant avvises
 * (`tenant_mismatch`), og en annen verdi gir en annen lagringstenant (ingen hardkodet eller utelatt tenant). Mot ekte Postgres 16 og runtime-rollen, uten nettverk (kanalen er ikke satt opp: leveringen feiler synlig, hendelsen lagres likevel).
 */
let db: Dx1Db;
beforeAll(async () => {
  db = await startDx1Db("mc13a-startplat");
  await seedDx1Tenants(db.adminPool, [{ tenant_id: "t-sp-owner", person_id: "p-sp-owner" }, { tenant_id: "t-sp-other", person_id: "p-sp-other" }]);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()?.();
});
const ON = { JARVIS_MC_SECEVENTS: "true" };
const started = async (platformTenantId: string): Promise<McSecurityEventsRuntime> => {
  const rt = await startMcSecurityEvents({ pool: db.appPool, platformTenantId, env: ON, log: () => undefined, sweepIntervalMs: 3_600_000 });
  stops.push(rt.stop);
  return rt;
};
const platformEvent = (): SecurityEvent => ({
  schema_version: 1, event_id: randomUUID(), scope: { kind: "platform" }, actor: { kind: "service", ref: "audit-verifier" }, action: "audit.checkpoint_failure", risk: "high", reason: "checkpoint_invalid", source: "audit_verifier",
  occurred_at: new Date(Date.now() - 1_000).toISOString(), correlation_id: `corr-sp-${randomUUID().slice(0, 8)}`
});
const storedAt = async (eventId: string): Promise<Array<{ tenant_id: string; scope: string }>> => (await db.adminPool.query("SELECT tenant_id, scope FROM security_events WHERE event_id = $1", [eventId])).rows as Array<{ tenant_id: string; scope: string }>;

describe("S08: platformTenantId fra oppstarten når recorderen", () => {
  it("en plattformhendelse bundet til systemtenanten lagres der med scope=platform; bundet til en annen tenant avvises (tenant_mismatch) og lagres ingen steder", async () => {
    const rt = await started("t-sp-owner");
    const event = platformEvent();
    await expect(rt.recorder.record(event, { boundTenantId: "t-sp-other", delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
    expect(await storedAt(event.event_id)).toEqual([]);
    const res = await rt.recorder.record(event, { boundTenantId: "t-sp-owner", delivery: "inline" });
    expect(res.status).toBe("recorded");
    expect(res.alerts).toHaveLength(1);
    expect(await storedAt(event.event_id)).toEqual([{ tenant_id: "t-sp-owner", scope: "platform" }]);
    const alert = await db.adminPool.query("SELECT tenant_id, scope, rule_id FROM security_alerts WHERE alert_id = $1", [res.alerts[0]?.alert_id]);
    expect(alert.rows).toEqual([{ tenant_id: "t-sp-owner", scope: "platform", rule_id: "audit_checkpoint_failure" }]);
  });

  it("en ANNEN platformTenantId gir en annen lagringstenant: verdien fra oppstarten brukes (ingen hardkodet eller utelatt tenant)", async () => {
    const rt = await started("t-sp-other");
    const event = platformEvent();
    await expect(rt.recorder.record(event, { boundTenantId: "t-sp-owner", delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
    const res = await rt.recorder.record(event, { boundTenantId: "t-sp-other", delivery: "inline" });
    expect(res.status).toBe("recorded");
    expect(await storedAt(event.event_id)).toEqual([{ tenant_id: "t-sp-other", scope: "platform" }]);
  });
});
