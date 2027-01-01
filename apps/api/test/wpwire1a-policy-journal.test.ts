import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { PolicyAuditSinkStats } from "@jarvis/core";
import { ControlCenterRegistry, type ControlCenterReport, type ControlSection } from "@jarvis/executive";
import type { PolicyAuditStats } from "@jarvis/policy";
import type { ToolDefinition } from "@jarvis/tool-gateway";
import { createAuthorityCenter } from "../src/control-center/authority.ts";
import { POLICY_JOURNAL_FLAG, POLICY_JOURNAL_MAX_DENIES, POLICY_JOURNAL_MAX_GROUPS } from "../src/control-center/policy-journal.ts";
import { registerControlCenters } from "../src/control-center/register.ts";
import { productionToolDefinitions } from "./support/production-tools.ts";
import { ScriptedPool, type ScriptedRule } from "./support/scripted-pool.ts";

/**
 * WP-WIRE1a: visningen av den varige policy-journalen (ekte SQL og RLS bevises i wpwire1a-policy-journal-db.test.ts, ekte sammensetning i wpwire1a-policy-journal-flight.test.ts).
 * Her: AV er usynlig (ingen spørring, byte-like seksjoner), PÅ krever eksakt `on` OG sluk `db`, og visningen bærer kun lukkede, redigerte og klippede felter.
 */
const NOW = new Date("2027-01-01T12:00:00.000Z");
const ME: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-owner", memory_space_id: "personal", session_id: "s", device_id: "dev-current", channel: "web", auth_strength: "signed" };
const DEFS: ToolDefinition[] = productionToolDefinitions();
const HERE = dirname(fileURLToPath(import.meta.url));

const SINK: PolicyAuditSinkStats = {
  mode: "db", queued: 0, max_queue: 2_000, max_per_tenant: 1_600, pressure: "ok", written: 12, rejected_full: 0, rejected_tenant_cap: 0, rejected_invalid: 0, skipped_unattributable: 0, flush_failures: 0, consecutive_failures: 0,
  last_failure_at: null, last_failure: null, last_written_at: NOW.toISOString(), degraded: false
};
const GATEWAY: PolicyAuditStats = { sink: "external", in_memory: 0, dropped_in_memory: 0, sink_failures: 0, sink_rejected: 0, last_failure_at: null, last_failure: null };
const policyAudit = (): { gateway: PolicyAuditStats; sink: PolicyAuditSinkStats } => ({ gateway: GATEWAY, sink: SINK });

type Rows = Array<Record<string, unknown>>;
interface Journal { totals?: Rows | Error; groups?: Rows; denies?: Rows }

const journalRules = (j: Journal = {}): ScriptedRule[] => [
  { match: /groups_total/, rows: j.groups ?? [{ decision: "DENY", reason: "kill_switch_active", capability_class: "A", n24: 1, n7: 3, groups_total: 2 }, { decision: "ALLOW", reason: "class_a_read", capability_class: "A", n24: 5, n7: 9, groups_total: 2 }] },
  { match: /decision = 'DENY'/, rows: j.denies ?? [{ decided_at: new Date("2027-01-01T11:00:00.000Z"), tool_id: "executive", action: "get_control_center", capability_class: "A", reason: "kill_switch_active", actor_kind: "person", process: "api" }] },
  { match: /FROM policy_decisions/, rows: j.totals ?? [{ decision: "ALLOW", n24: 5, n7: 9 }, { decision: "DENY", n24: 1, n7: 3 }] }
];

const journalQueries = (pool: ScriptedPool): Array<{ sql: string; tenant: string | null }> => pool.queries.filter((q) => /policy_decisions/.test(q.sql));

async function report(opts: { pool: ScriptedPool; policyJournal?: true }): Promise<ControlCenterReport> {
  const center = createAuthorityCenter({
    pool: opts.pool.asPool(),
    env: {},
    authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-owner"] },
    toolGateway: { list: () => DEFS, get: (t: string, a: string) => DEFS.find((d) => d.tool_id === t && d.action === a), policyFlags: () => ({ class_d_pipeline_enforced: true, credential_binding_active: true }) },
    ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] },
    killSwitch: { currentStateDurable: async () => null },
    policyAudit,
    ...(opts.policyJournal ? { policyJournal: opts.policyJournal } : {})
  });
  const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  registry.register(center);
  return (await registry.report("authority", ME)) as ControlCenterReport;
}

const journalSection = (r: ControlCenterReport): ControlSection | undefined => r.sections.find((s) => s.id === "policy_journal");

describe("AV og PÅ i Autoritet-senteret", () => {
  it("AV: ingen spørring mot journalen og ingen seksjon; PÅ: samme seksjoner byte for byte, og journalen sist", async () => {
    const offPool = new ScriptedPool(journalRules());
    const off = await report({ pool: offPool });
    expect(journalQueries(offPool)).toEqual([]);
    expect(journalSection(off)).toBeUndefined();

    const onPool = new ScriptedPool(journalRules());
    const on = await report({ pool: onPool, policyJournal: true });
    expect(journalQueries(onPool)).toHaveLength(3);
    expect(on.sections.at(-1)?.id).toBe("policy_journal");
    expect(JSON.stringify(on.sections.slice(0, -1))).toBe(JSON.stringify(off.sections));
    expect(JSON.stringify(on.actions)).toBe(JSON.stringify(off.actions));
  });

  it("alle spørringene kjører tenant-skopet under leserens tenant og SELEKTERER aldri person, sesjon, oppgave eller spor", async () => {
    const pool = new ScriptedPool(journalRules());
    await report({ pool, policyJournal: true });
    for (const q of journalQueries(pool)) {
      expect(q.tenant).toBe("tenant-owner");
      expect(q.sql).toMatch(/WHERE tenant_id = \$1/);
      expect(q.sql).not.toMatch(/person_id|session_id|task_id|trace_id|\*\s+FROM/);
    }
    const source = readFileSync(join(HERE, "..", "src", "control-center", "policy-journal.ts"), "utf8");
    for (const sql of source.match(/`[^`]*FROM policy_decisions[^`]*`/g) ?? []) expect(sql).not.toMatch(/person_id|session_id|task_id|trace_id/);
  });

  it("innholdet: tellinger per vindu, grunn og klasse, og de nyeste avslagene med kun lukkede felter", async () => {
    const section = journalSection(await report({ pool: new ScriptedPool(journalRules()), policyJournal: true })) as ControlSection;
    expect(section.status).toBe("OK");
    expect(section.summary_no).toContain("Siste 24 t: 6 avgjørelser (1 avslag). Siste 7 d: 12 (3 avslag).");
    expect(section.items.map((i) => i.id)).toEqual(["journal_totals", "journal_group_1", "journal_group_2", "journal_deny_1"]);
    expect(section.items[0]?.facts).toEqual({ allow_24h: 5, deny_24h: 1, allow_7d: 9, deny_7d: 3 });
    expect(section.items[1]?.facts).toEqual({ decision: "DENY", reason: "kill_switch_active", capability_class: "A", count_24h: 1, count_7d: 3 });
    expect(section.items[3]).toMatchObject({
      label: "Avslag: executive.get_control_center", observed_at: "2027-01-01T11:00:00.000Z",
      facts: { decided_at: "2027-01-01T11:00:00.000Z", tool_id: "executive", action: "get_control_center", capability_class: "A", reason: "kill_switch_active", actor_kind: "person", process: "api" }
    });
    for (const item of section.items) expect(Object.keys(item.facts ?? {})).not.toEqual(expect.arrayContaining(["person_id", "session_id", "task_id", "trace_id"]));
  });

  it("flere grunnkombinasjoner enn grensen sies det fra om", async () => {
    const groups = Array.from({ length: POLICY_JOURNAL_MAX_GROUPS }, (_, i) => ({ decision: "ALLOW", reason: `reason_${i}`, capability_class: "A", n24: 1, n7: 1, groups_total: POLICY_JOURNAL_MAX_GROUPS + 7 }));
    const pool = new ScriptedPool(journalRules({ groups }));
    const section = journalSection(await report({ pool, policyJournal: true })) as ControlSection;
    expect(section.summary_no).toContain("7 sjeldnere grunnkombinasjoner vises ikke.");
    expect(pool.queries.find((q) => /groups_total/.test(q.sql))?.sql).toContain(`LIMIT ${POLICY_JOURNAL_MAX_GROUPS}`);
    expect(pool.queries.find((q) => /decision = 'DENY'/.test(q.sql))?.sql).toContain(`ORDER BY decided_at DESC, decision_id LIMIT ${POLICY_JOURNAL_MAX_DENIES}`);
  });

  it("fiendtlig radinnhold redigeres og klippes, og ukjente verdier blir «ukjent»", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const groups = [{ decision: "SNEAKY", reason: `lekkasje ${token}\u0000\u001b[31m rødt`, capability_class: "Z", n24: 1, n7: 1, groups_total: 1 }];
    const denies = [{ decided_at: "ikke en dato", tool_id: `${"x".repeat(119)}\u{1F600}`, action: "a".repeat(400), capability_class: "D", reason: "r".repeat(300), actor_kind: "root", process: null }];
    const section = journalSection(await report({ pool: new ScriptedPool(journalRules({ groups, denies })), policyJournal: true })) as ControlSection;
    const text = JSON.stringify(section);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/\\u0000|\\u001b/);
    const group = section.items.find((i) => i.id === "journal_group_1");
    expect(group?.facts).toMatchObject({ decision: "DENY", capability_class: "ukjent" });
    const deny = section.items.find((i) => i.id === "journal_deny_1");
    expect(deny?.facts).toMatchObject({ decided_at: null, actor_kind: "ukjent", process: null });
    expect(String(deny?.facts?.["reason"]).length).toBe(120);
    expect(String(deny?.facts?.["action"]).length).toBe(120);
    const tool = String(deny?.facts?.["tool_id"]);
    expect(tool).toBe("x".repeat(119));
    expect(/[\ud800-\udfff]/.test(tool)).toBe(false);
  });

  it("en journal som ikke kan leses gir UKJENT seksjon uten feiltekst; resten av senteret står", async () => {
    const pool = new ScriptedPool(journalRules({ totals: new Error("SELECT * FROM policy_decisions failed for tenant-owner") }));
    const result = await report({ pool, policyJournal: true });
    const section = journalSection(result) as ControlSection;
    expect(section).toMatchObject({ status: "UNKNOWN", measured: false, items: [] });
    expect(section.summary_no).toBe("Ikke målt: journalen kunne ikke leses (Error)");
    expect(result.sections.find((s) => s.id === "policies")?.items.map((i) => i.id)).toContain("policy_audit");
  });
});

describe("register.ts: PÅ krever eksakt `on` OG sluk `db`", () => {
  async function sectionsFor(env: Record<string, string>, withSink: boolean): Promise<string[]> {
    const pool = new ScriptedPool(journalRules());
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registerControlCenters(registry, {
      pool: pool.asPool(), env, toolGateway: { list: () => DEFS, get: () => undefined } as never,
      ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] } as never,
      killSwitch: { currentStateDurable: async () => null },
      ...(withSink ? { policyAudit } : {})
    });
    const result = (await registry.report("authority", ME)) as ControlCenterReport;
    expect(journalQueries(pool).length > 0).toBe(result.sections.some((s) => s.id === "policy_journal"));
    return result.sections.map((s) => s.id);
  }

  it("flagget eksakt `on` og sluk koblet: seksjonen finnes", async () => {
    expect(await sectionsFor({ [POLICY_JOURNAL_FLAG]: "on" }, true)).toContain("policy_journal");
  });

  it("andre verdier, og sluk AV, gir ingen seksjon og ingen spørring", async () => {
    for (const value of ["", "true", "ON", " on", "1", "off"]) expect(await sectionsFor({ [POLICY_JOURNAL_FLAG]: value }, true), value).not.toContain("policy_journal");
    expect(await sectionsFor({}, true)).not.toContain("policy_journal");
    expect(await sectionsFor({ [POLICY_JOURNAL_FLAG]: "on" }, false)).not.toContain("policy_journal");
  });
});
