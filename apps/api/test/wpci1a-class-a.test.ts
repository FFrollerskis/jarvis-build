import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { PgApprovalStore } from "@jarvis/core";
import { retentionWindows, runExperienceProjection } from "@jarvis/learning";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type SecretProvider, type ToolTransport } from "@jarvis/tool-gateway";
import { createExperiencePorts } from "../src/experience-ledger-wiring.ts";
import { freshTenant, insertTask, startCiDb, type CiDb } from "../../../modules/learning/test/support/ci-db.ts";

/**
 * WP-CI1a: PARTIAL/DEFERRED, dokumentert som test. ToolGateway skriver ingen `tool_executions`-rad for klasse A (rene lesinger), så registeret får aldri en `tool.read`-erfaring i produksjon; en egen lesekilde er en
 * senere pakke. Feiler denne testen fordi klasse A har fått en rad, må utfallsreglene, runbooken og CI0-kildekartet gjennomgås på nytt.
 */
let db: CiDb;
beforeAll(async () => {
  db = await startCiDb("ci1aclassa");
}, 300_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const secrets: SecretProvider = { name: "test", async get() { return "s" + "ecret-" + "stub"; } };

describe("klasse A gir aldri en rad i verktøyledgeren", () => {
  it("ekte ToolGateway: en klasse A-lesing med jobbkobling skriver ingen tool_executions-rad, mens B og C gjør det; registeret får ingen `tool.read`", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const identity: IdentityContext = { person_id: person, tenant_id: tenant, memory_space_id: "personal", session_id: "s-class-a", device_id: "d-class-a", channel: "voice", auth_strength: "active" };
    const taskId = await insertTask(db.admin, { tenant, person, contract: { allowed_memory_spaces: ["personal"] } });
    const invoked: string[] = [];
    const transport: ToolTransport = { async invoke(action) { invoked.push(action); return { external_id: `evt-${randomUUID()}`, data: { events: [] } as JsonValue }; } };
    const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.app), killSwitch: new KillSwitch(), authority: { owner_person_id: person, owner_tenants: [tenant] } });
    const gateway = new ToolGateway(db.app, policy, secrets);
    for (const tool of firstWaveTools({ calendar: transport })) gateway.register(tool);
    // En syntetisk klasse B-handling som kontrast (kalenderfamilien har kun A og C).
    gateway.register({ ...gateway.get("calendar", "read_events")!, action: "draft_event", capability_class: "B" });

    const range = { from: new Date().toISOString(), to: new Date(Date.now() + 3_600_000).toISOString() };
    const read = await gateway.execute({ identity, tool_id: "calendar", action: "read_events", parameters: range, task_id: taskId });
    const draft = await gateway.execute({ identity, tool_id: "calendar", action: "draft_event", parameters: range, task_id: taskId });
    const created = await gateway.execute({ identity, tool_id: "calendar", action: "create_event", parameters: { title: "x", start: range.from, end: range.to }, task_id: taskId, idempotency_key: `k-${randomUUID()}` });
    expect([read.ok, draft.ok, created.ok]).toEqual([true, true, true]);
    expect(invoked).toContain("read_events");

    const ledger = (await db.admin.query("SELECT action FROM tool_executions WHERE tenant_id = $1 ORDER BY action", [tenant])).rows.map((r) => (r as { action: string }).action);
    expect(ledger).toEqual(["create_event", "draft_event"]);
    await runExperienceProjection({ pool: db.app, tenantId: tenant, ports: createExperiencePorts(gateway), windows: retentionWindows() });
    const rows = (await db.admin.query("SELECT task_family, features ->> 'action' AS action FROM ci_experiences WHERE tenant_id = $1 AND source_id = 'tool_executions' ORDER BY 2", [tenant])).rows as Array<{ task_family: string; action: string }>;
    expect(rows.map((r) => r.action)).toEqual(["create_event", "draft_event"]);
    expect(rows.map((r) => r.task_family)).not.toContain("tool.read");
  }, 120_000);
});
