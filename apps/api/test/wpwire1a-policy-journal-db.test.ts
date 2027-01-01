import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POLICY_JOURNAL_MAX_DENIES, POLICY_JOURNAL_MAX_GROUPS, readPolicyJournal } from "../src/control-center/policy-journal.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-WIRE1a: journalleseren mot EKTE Postgres som app-rollen (jarvis_app, RLS gjelder). Beviser vinduene (24 t og 7 d), grupperingen, de nyeste 20 avslagene, tenant-isolasjonen og at person, sesjon, oppgave og spor aldri kommer med.
 */
let db: H0Db;
const A = "tenant-pj-a";
const B = "tenant-pj-b";
const NOW = new Date("2027-01-01T12:00:00.000Z");
const H = 3_600_000;

let seq = 0;
async function decision(tenant: string, hoursAgo: number, verdict: "ALLOW" | "DENY", reason: string, over: { cls?: string; tool?: string; action?: string } = {}): Promise<void> {
  seq += 1;
  await db.adminPool.query(
    `INSERT INTO policy_decisions (tenant_id, decision_id, decided_at, decision, reason, person_id, actor_kind, session_id, tool_id, action, capability_class, task_id, trace_id, process)
     VALUES ($1, $2, $3, $4, $5, 'person-hemmelig', 'person', 'sess-hemmelig', $6, $7, $8, 'task-hemmelig', 'trace-hemmelig', 'api')`,
    [tenant, `decision-${seq}-${tenant}`, new Date(NOW.getTime() - hoursAgo * H), verdict, reason, over.tool ?? "finance", over.action ?? "create_payment_intent", over.cls ?? "C"]
  );
}

beforeAll(async () => {
  db = await startH0Db("pj");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: "person-pj-a" }, { tenant_id: B, person_id: "person-pj-b" }]);
  await decision(A, 1, "ALLOW", "class_a_read", { cls: "A", tool: "executive", action: "get_control_center" });
  await decision(A, 2, "ALLOW", "class_a_read", { cls: "A" });
  await decision(A, 30, "ALLOW", "class_a_read", { cls: "A" });
  await decision(A, 24 * 8, "ALLOW", "class_a_read", { cls: "A" });
  await decision(A, 3, "DENY", "kill_switch_active", { cls: "A" });
  await decision(A, 23, "DENY", "class_c_no_mandate");
  await decision(A, 25, "DENY", "class_c_no_mandate");
  await decision(A, 6 * 24, "DENY", "class_c_no_mandate");
  await decision(A, 40 * 24, "DENY", "connector_frozen", { tool: "gmail", action: "send_message" });
  for (let i = 0; i < 3; i += 1) await decision(B, 1, "DENY", "kill_switch_active", { tool: "b-verktoy", action: "b-handling" });
  await decision(B, 1, "ALLOW", "b-grunn", { cls: "B" });
}, 240_000);

afterAll(async () => { await db?.stop(); });

describe("readPolicyJournal mot ekte Postgres", () => {
  it("vinduene, grupperingen og de nyeste avslagene er riktige, kun for egen tenant", async () => {
    const journal = await readPolicyJournal(db.appPool, A, NOW.getTime());
    expect(journal.totals).toEqual({ allow_24h: 2, deny_24h: 2, allow_7d: 3, deny_7d: 4 });
    expect(journal.groups).toEqual([
      { decision: "ALLOW", reason: "class_a_read", capability_class: "A", count_24h: 2, count_7d: 3 },
      { decision: "DENY", reason: "class_c_no_mandate", capability_class: "C", count_24h: 1, count_7d: 3 },
      { decision: "DENY", reason: "kill_switch_active", capability_class: "A", count_24h: 1, count_7d: 1 }
    ]);
    expect(journal.groups_total).toBe(3);
    expect(journal.denies.map((d) => d.reason)).toEqual(["kill_switch_active", "class_c_no_mandate", "class_c_no_mandate", "class_c_no_mandate", "connector_frozen"]);
    expect(journal.denies[4]).toEqual({ decided_at: new Date(NOW.getTime() - 40 * 24 * H).toISOString(), tool_id: "gmail", action: "send_message", capability_class: "C", reason: "connector_frozen", actor_kind: "person", process: "api" });
    const text = JSON.stringify(journal);
    for (const hidden of ["person-hemmelig", "sess-hemmelig", "task-hemmelig", "trace-hemmelig", "b-verktoy", "b-grunn"]) expect(text, hidden).not.toContain(hidden);
  });

  it("en annen tenant ser kun sine egne rader, og en tenant uten rader får en tom journal", async () => {
    const other = await readPolicyJournal(db.appPool, B, NOW.getTime());
    expect(other.totals).toEqual({ allow_24h: 1, deny_24h: 3, allow_7d: 1, deny_7d: 3 });
    expect(other.denies).toHaveLength(3);
    const empty = await readPolicyJournal(db.appPool, "tenant-pj-ukjent", NOW.getTime());
    expect(empty).toEqual({ totals: { allow_24h: 0, deny_24h: 0, allow_7d: 0, deny_7d: 0 }, groups: [], groups_total: 0, denies: [] });
  });

  it("maks 20 avslag og maks 40 grupper, og resten telles", async () => {
    await db.adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-pj-mange', 'tenant-pj-mange', 'business')");
    for (let i = 0; i < POLICY_JOURNAL_MAX_GROUPS + 5; i += 1) await decision("tenant-pj-mange", i % 20, "DENY", `grunn_${String(i).padStart(2, "0")}`);
    const journal = await readPolicyJournal(db.appPool, "tenant-pj-mange", NOW.getTime());
    expect(journal.groups).toHaveLength(POLICY_JOURNAL_MAX_GROUPS);
    expect(journal.groups_total).toBe(POLICY_JOURNAL_MAX_GROUPS + 5);
    expect(journal.denies).toHaveLength(POLICY_JOURNAL_MAX_DENIES);
    const times = journal.denies.map((d) => Date.parse(d.decided_at as string));
    expect(times).toEqual([...times].sort((x, y) => y - x));
  });
});
