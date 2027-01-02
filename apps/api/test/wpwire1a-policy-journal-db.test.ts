import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { policyJournalSection, readPolicyJournal } from "../src/control-center/policy-journal.ts";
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
const newTenant = async (tenant: string): Promise<void> => { await db.adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]); };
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
    await newTenant("tenant-pj-mange");
    for (let i = 0; i < 45; i += 1) await decision("tenant-pj-mange", i % 20, "DENY", `grunn_${String(i).padStart(2, "0")}`);
    const journal = await readPolicyJournal(db.appPool, "tenant-pj-mange", NOW.getTime());
    expect(journal.groups).toHaveLength(40);
    expect(journal.groups_total).toBe(45);
    expect(journal.denies).toHaveLength(20);
    const times = journal.denies.map((d) => Date.parse(d.decided_at as string));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect(policyJournalSection(journal, NOW.toISOString()).summary_no).toContain("5 sjeldnere grunnkombinasjoner vises ikke.");
  });

  it("avslag fra authority v2 vises med de grove kodene, like kombinasjoner slås sammen, og detaljkoden kommer aldri ut", async () => {
    await newTenant("tenant-pj-v2");
    const t = "tenant-pj-v2";
    await decision(t, 1, "DENY", "class_d_v2_approver_limit_exceeded", { cls: "D" });
    await decision(t, 2, "DENY", "class_d_v2_approver_limit_exceeded", { cls: "D" });
    await decision(t, 3, "DENY", "class_d_v2_approver_membership_expired", { cls: "D" });
    await decision(t, 30, "DENY", "class_d_v2_approver_membership_expired", { cls: "D" });
    await decision(t, 4, "DENY", "class_d_v2_approver_role_not_permitted", { cls: "C" });
    await decision(t, 5, "DENY", "authority_v2_viewer_auditor_read_only", { cls: "C" });
    await decision(t, 6, "DENY", "authority_v2_kode_som_ikke_finnes", { cls: "C" });
    await decision(t, 7, "ALLOW", "class_d_v2_valid_signed_approval", { cls: "D" });
    const journal = await readPolicyJournal(db.appPool, t, NOW.getTime());
    expect(journal.groups).toEqual([
      { decision: "DENY", reason: "approval_not_authorized", capability_class: "D", count_24h: 3, count_7d: 4 },
      { decision: "DENY", reason: "action_not_permitted", capability_class: "C", count_24h: 2, count_7d: 2 },
      { decision: "ALLOW", reason: "class_d_v2_valid_signed_approval", capability_class: "D", count_24h: 1, count_7d: 1 },
      { decision: "DENY", reason: "approval_not_authorized", capability_class: "C", count_24h: 1, count_7d: 1 }
    ]);
    expect(journal.groups_total).toBe(4);
    expect(journal.denies.map((d) => d.reason)).toEqual(["approval_not_authorized", "approval_not_authorized", "approval_not_authorized", "approval_not_authorized", "action_not_permitted", "action_not_permitted", "approval_not_authorized"]);
    const text = JSON.stringify(journal) + JSON.stringify(policyJournalSection(journal, NOW.toISOString()));
    for (const code of ["approver_limit_exceeded", "approver_membership_expired", "approver_role_not_permitted", "viewer_auditor_read_only", "kode_som_ikke_finnes"]) expect(text, code).not.toContain(code);
  });

  it("sammenslåingen skjer før grensen på 40, og én skjult kombinasjon sies i entall", async () => {
    await newTenant("tenant-pj-grense");
    const t = "tenant-pj-grense";
    for (let i = 0; i < 40; i += 1) for (let n = 0; n < 3; n += 1) await decision(t, 1 + n, "DENY", `grunn_${String(i).padStart(2, "0")}`);
    // Hver av de to detaljkodene alene ligger under alle de 40 andre; slått sammen (samme grove kode) ligger de over.
    for (const code of ["class_d_v2_approver_limit_exceeded", "class_d_v2_approver_membership_expired"]) for (let n = 0; n < 2; n += 1) await decision(t, 1 + n, "DENY", code);
    const journal = await readPolicyJournal(db.appPool, t, NOW.getTime());
    expect(journal.groups).toHaveLength(40);
    expect(journal.groups[0]).toEqual({ decision: "DENY", reason: "approval_not_authorized", capability_class: "C", count_24h: 4, count_7d: 4 });
    expect(journal.groups_total).toBe(41);
    expect(policyJournalSection(journal, NOW.toISOString()).summary_no).toContain("1 sjeldnere grunnkombinasjon vises ikke.");
  }, 120_000);
});
