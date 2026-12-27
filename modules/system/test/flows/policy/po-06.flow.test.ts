import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * PO-06: revisjonsrad og policy-avgjørelse per verktøykall, og hva en død journal gjør med utfallet. Ekte api-prosess, ekte Postgres (RLS).
 *
 * To journaler: `audit_events` (skrives i tjenestenes egne transaksjoner) og `policy_decisions` (asynkron sink med kø, slått på her). Journalene tvinges ned som
 * databaseadministrator (rettighet tas bort, eller en avvisende trigger) og settes opp igjen.
 *
 *  - Død policy-journal: avgjørelsene er de samme (sinken er aldri del av avgjørelsen); hendelsene ligger i kø og skrives når journalen er tilbake.
 *  - Død revisjonsjournal: hver forespørsel avvises før verktøykjøringen (identitetsoppslaget skriver selv i journalen), så ingenting utføres.
 *  - Revisjonsraden for selve utførelsen feiler: kallet er alt gjort (leverandør-/transportkallet ligger utenfor transaksjonen, D-392), så det meldes aldri som
 *    utført. En lesing gir ingen data. En skriving (B, og nøstede C og D) svarer 409 `outcome_unconfirmed` (WP-SECFIX25): reservasjonen skrevet FØR effekten står
 *    igjen, og en lik skriving uten nøkkel utføres ikke på nytt (sikkerhetsbrytere stoppes aldri). Nøklede varianter og klasse C/D-pipelinene bevises mot ekte
 *    Postgres i `modules/tool-gateway/test` (PO-04 dekker avstemmingen).
 */
const flow = defineFlow("PO-06");

interface Call {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly tool: string;
  readonly action: string;
}

const call = (path: string, tool: string, action: string, parameters: Record<string, unknown> = {}): Call => ({ path, body: { action, parameters }, tool, action });
const ATTENTION = call("/executive/query", "executive", "get_attention_queue");
const LIST_GOALS = call("/governance/query", "governance", "list_goals");
const createGoal = (title: string): Call => call("/governance/mutate", "governance", "create_goal", { title });
const maintenance = call("/runrate/maintenance", "run_rate", "record_connector_maintenance", { connector_id: "gmail", event_kind: "upgrade", minutes: 5, reason: "sys-po06" });
const killSwitch = (action: "activate_kill_switch" | "deactivate_kill_switch"): Call =>
  call("/executive/mutate", "executive", action, action === "activate_kill_switch" ? { reason: "sys-po06" } : {});

const field = (row: Row, name: string): string => String(row[name]);
const decisionRef = (row: Row): unknown => (row["payload"] as Record<string, unknown>)["policy_decision_id"];
const code = (res: HttpResult): unknown[] => [res.status, (res.body as { reason?: string; error?: string }).reason ?? (res.body as { error?: string }).error];

describe(`${flow.id} hvert kall journalføres i to journaler; hva en død journal gjør med utfallet`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  let bWeb: OwnerDevice;

  const send = (device: OwnerDevice, spec: Call): Promise<HttpResult> => device.post(spec.path, { grant_token: device.grantToken, ...spec.body });
  const succeed = async (spec: Call): Promise<HttpResult> => {
    const res = await send(web, spec);
    expect(res.status, `${spec.tool}.${spec.action}: ${res.text}`).toBe(200);
    return res;
  };
  /** Revisjonsradene for verktøykall (`tool.*`), i skriverekkefølge. */
  const toolAudit = async (tenant: TenantSeed): Promise<Row[]> =>
    (await system.rows.of("audit_events", tenant.tenantId)).filter((row) => field(row, "type").startsWith("tool.")).sort((a, b) => Number(a["audit_id"]) - Number(b["audit_id"]));
  const decisions = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("policy_decisions", tenant.tenantId);
  /** Sinken skriver i puljer: vent til hver avgjørelse revisjonsradene peker på står i journalen. */
  const journaled = (rows: Row[], timeoutMs = 15_000): Promise<Map<string, Row>> =>
    until("policy_decisions", async () => {
      const byId = new Map((await decisions(owner)).map((row) => [field(row, "decision_id"), row]));
      return rows.every((row) => byId.has(String(decisionRef(row)))) ? byId : undefined;
    }, timeoutMs, 200);
  /** Raden og avgjørelsen handler om samme kall (verktøy, handling, utfall, person, sesjon). */
  const expectPair = (audit: Row, decision: Row | undefined): void => {
    expect(decision, `${field(audit, "tool_id")}.${field(audit, "action")}`).toBeDefined();
    expect([decision?.["tool_id"], decision?.["action"], decision?.["decision"], decision?.["person_id"], decision?.["session_id"]])
      .toEqual([audit["tool_id"], audit["action"], audit["decision"], audit["person_id"], audit["session_id"]]);
  };
  const effects = async (): Promise<number[]> =>
    [(await system.rows.of("goals", owner.tenantId)).length, (await system.rows.of("connector_maintenance_log", owner.tenantId)).length, (await system.rows.of("tool_executions", owner.tenantId)).length];

  beforeAll(async () => {
    system = await System.create({ label: "po-06" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({ flags: { JARVIS_POLICY_AUDIT_SINK: "db" } });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po06-web", kind: "web_browser" });
    bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-po06-b-web", kind: "web_browser" });
    for (const device of [web, bWeb]) await device.authorize({ channel: "web" });
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  }, 60_000);

  flow.step("lesing, skriving og nøstede kall: hver utførelse har nøyaktig én revisjonsrad og én policy-avgjørelse som peker på hverandre", async () => {
    const top = [ATTENTION, createGoal("sys-po06 maal en"), maintenance, LIST_GOALS];
    const sessions: string[] = [];
    for (const spec of top) {
      const res = await succeed(spec);
      const session = (res.body as { session_id?: string }).session_id;
      if (session !== undefined) sessions.push(session);
    }
    const audit = await toolAudit(owner);
    const byId = await journaled(audit);
    expect(audit.map((row) => field(row, "type")).every((type) => type === "tool.executed")).toBe(true);
    expect((await decisions(owner)).length).toBe(audit.length);
    expect(new Set(audit.map(decisionRef)).size).toBe(audit.length);
    for (const row of audit) expectPair(row, byId.get(String(decisionRef(row))));
    for (const spec of top) expect(audit.filter((row) => row["tool_id"] === spec.tool && row["action"] === spec.action), spec.action).toHaveLength(1);
    // Kontrollsenterets oppmerksomhetskø setter sammen flere nøstede kall: de journalføres like fullt.
    expect(audit.filter((row) => row["tool_id"] === "situations").length).toBeGreaterThan(1);
    expect(new Set(audit.map((row) => row["session_id"]))).toEqual(new Set(sessions));
  }, 60_000);

  flow.negative("avslag journalføres med grunn; et avslag før policy-motoren gir revisjonsrad uten avgjørelse", async () => {
    await succeed(killSwitch("activate_kill_switch"));
    expect(code(await send(web, LIST_GOALS))).toEqual([403, "kill_switch_active"]);
    const denied = (await toolAudit(owner)).filter((row) => row["reason"] === "kill_switch_active");
    expect(denied.map((row) => [row["type"], row["decision"], row["tool_id"], row["action"]])).toEqual([["tool.denied", "DENY", "governance", "list_goals"]]);
    const decision = (await journaled(denied)).get(String(decisionRef(denied[0] as Row)));
    expectPair(denied[0] as Row, decision);
    expect(decision?.["reason"]).toBe("kill_switch_active");

    // Eier-porten i verktøydefinisjonen nekter før policy-motoren spørres: det finnes da ingen avgjørelse å journalføre.
    expect(code(await send(bWeb, call("/runrate/query", "run_rate", "get_cost_overview")))).toEqual([403, "owner_only"]);
    const early = (await toolAudit(tenantB)).filter((row) => row["tool_id"] === "run_rate");
    expect(early.map((row) => [row["type"], row["decision"], row["reason"], decisionRef(row)])).toEqual([["tool.denied", "DENY", "owner_only", undefined]]);
    await sleep(1_500);
    expect((await decisions(tenantB)).filter((row) => row["tool_id"] === "run_rate")).toEqual([]);

    await succeed(killSwitch("deactivate_kill_switch"));
    expect(await system.rows.controlState("kill_switch")).toEqual([]);
  }, 60_000);

  flow.step("død policy-journal: samme utfall og revisjonsrader, avgjørelsene venter i kø og skrives når journalen er tilbake", async () => {
    await system.db.adminPool.query("REVOKE INSERT ON policy_decisions FROM jarvis_app");
    const before = (await toolAudit(owner)).length;
    await succeed(LIST_GOALS);
    await succeed(createGoal("sys-po06 maal to"));
    await succeed(killSwitch("activate_kill_switch"));
    expect(code(await send(web, LIST_GOALS))).toEqual([403, "kill_switch_active"]);
    await succeed(killSwitch("deactivate_kill_switch"));

    const fresh = (await toolAudit(owner)).slice(before);
    expect(fresh.map((row) => `${field(row, "tool_id")}.${field(row, "action")}:${field(row, "decision")}`).sort()).toEqual([
      "executive.activate_kill_switch:ALLOW", "executive.deactivate_kill_switch:ALLOW", "governance.create_goal:ALLOW", "governance.list_goals:ALLOW", "governance.list_goals:DENY",
      "owner_controls.activate_kill_switch:ALLOW", "owner_controls.deactivate_kill_switch:ALLOW"
    ]);
    // Ingen av avgjørelsene er skrevet, og loggen sier fra om det (kun feilkode).
    await until("sink degraded", async () => ((await system.startupFailures()).some((line) => line.includes("policy_audit_sink_degraded")) ? true : undefined), 15_000, 200);
    const stored = new Set((await decisions(owner)).map((row) => field(row, "decision_id")));
    expect(fresh.filter((row) => stored.has(String(decisionRef(row))))).toEqual([]);
    system.allowStderr({ msg: "policy_audit_sink_degraded", reason: "PO-06: beslutningsjournalen avvises med vilje og kommer tilbake" });

    await system.db.adminPool.query("GRANT INSERT ON policy_decisions TO jarvis_app");
    const byId = await journaled(fresh, 90_000);
    for (const row of fresh) expectPair(row, byId.get(String(decisionRef(row))));
  }, 150_000);

  flow.step("død revisjonsjournal: forespørselen avvises før noe verktøy kjører, ingenting skrives og ingen data gis ut", async () => {
    const effectsBefore = await effects();
    const auditBefore = (await system.rows.of("audit_events", owner.tenantId)).length;
    await system.db.adminPool.query("REVOKE INSERT ON audit_events FROM jarvis_app");
    for (const spec of [LIST_GOALS, createGoal("sys-po06 maal tre"), maintenance, killSwitch("activate_kill_switch")]) {
      const res = await send(web, spec);
      expect([res.status, Object.keys(res.body as Record<string, unknown>).sort()], `${spec.action}: ${res.text}`).toEqual([500, ["error", "request_id"]]);
    }
    const failures = await system.startupFailures();
    expect(failures.filter((line) => line.includes("route_unhandled_error") && line.includes("audit_events")).length, failures.join("\n")).toBe(4);
    system.allowStderr({ msg: "route_unhandled_error", match: { error: "permission denied for table audit_events" }, reason: "PO-06: revisjonsjournalen avvises med vilje" });
    await system.db.adminPool.query("GRANT INSERT ON audit_events TO jarvis_app");
    expect(await effects()).toEqual(effectsBefore);
    expect((await system.rows.of("audit_events", owner.tenantId)).length).toBe(auditBefore);
    expect(await system.rows.controlState("kill_switch")).toEqual([]);
    await succeed(LIST_GOALS);
  }, 60_000);

  flow.step("revisjonsraden for utførelsen feiler: lesing gir ingen data, skriving (B, nøstet C og D) svarer ubekreftet, sporet fra før effekten står, og en lik skriving utføres ikke på nytt", async () => {
    await system.db.adminPool.query("CREATE FUNCTION public.sys_po06_reject_executed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'sys_po06_audit_down'; END $$");
    await system.db.adminPool.query("CREATE TRIGGER sys_po06_reject_executed BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'tool.executed') EXECUTE FUNCTION public.sys_po06_reject_executed()");
    const executed = async (): Promise<number> => (await toolAudit(owner)).filter((row) => row["type"] === "tool.executed").length;
    const executedBefore = await executed();
    const reserved = async (): Promise<string[]> =>
      (await system.rows.of("tool_executions", owner.tenantId, { column: "status", value: "reserved" })).map((row) => `${field(row, "tool_id")}.${field(row, "action")}`).sort();
    const reservedBefore = await reserved();
    // Pausene er en global tabell (ingen tenant-kolonne).
    const paused = async (): Promise<string[]> => (await system.db.adminPool.query("SELECT domain FROM situation_domain_pauses")).rows.map((row) => String((row as Row)["domain"]));
    const [goalsBefore, maintenanceBefore] = await effects();
    const goal = createGoal("sys-po06 maal fire");
    const pause = call("/executive/mutate", "executive", "pause_domain", { domain: "business", reason: "sys-po06" });

    const read = await send(web, LIST_GOALS);
    expect([read.status, read.body]).toEqual([403, { error: "tool_denied", reason: "postcondition_unverified:ledger_finalize_failed" }]);
    // Skrivinger: effekten har skjedd, så svaret er ubekreftet (409), aldri «nektet» og aldri «utført». Nøstede kall (C og D) melder det samme oppover.
    for (const spec of [maintenance, goal]) expect(code(await send(web, spec)), spec.action).toEqual([409, "postcondition_unverified:ledger_finalize_failed"]);
    for (const spec of [pause, killSwitch("activate_kill_switch")]) expect(code(await send(web, spec)), spec.action).toEqual([409, "tool_failed:outcome_unknown:nested_call"]);
    expect(await executed()).toBe(executedBefore);
    expect((await effects()).slice(0, 2)).toEqual([goalsBefore! + 1, maintenanceBefore! + 1]);
    expect(await paused()).toEqual(["business"]);
    expect((await system.rows.controlState("kill_switch")).length).toBe(1);
    // Sporet ble skrevet før effekten: hver utførelse uten ført utfall står som `reserved`.
    expect(await reserved()).toEqual([...reservedBefore, "governance.create_goal", "owner_controls.activate_kill_switch", "run_rate.record_connector_maintenance", "situations.pause_domain"].sort());
    // Avgjørelsen er journalført selv om utførelsen ikke lot seg revidere, så kallet kan spores.
    await until("decision", async () => ((await decisions(owner)).filter((row) => row["action"] === "record_connector_maintenance").length >= 2 ? true : undefined), 15_000, 200);

    const failures = await system.startupFailures();
    expect(failures.filter((line) => line.includes("tool_ledger_finalize_failed")).length, failures.join("\n")).toBe(5);
    system.allowStderr({ msg: "tool_ledger_finalize_failed", reason: "PO-06: revisjonsraden for utførelsen avvises med vilje" });
    await system.db.adminPool.query("DROP TRIGGER sys_po06_reject_executed ON audit_events");
    await system.db.adminPool.query("DROP FUNCTION public.sys_po06_reject_executed()");

    // Journalen er tilbake: sikkerhetsbrytere stoppes aldri av et tidligere forsøk, men en lik skriving uten nøkkel utføres ikke på nytt uten avklaring.
    await succeed(killSwitch("deactivate_kill_switch"));
    expect(await system.rows.controlState("kill_switch")).toEqual([]);
    const afterEffects = await effects();
    for (const spec of [maintenance, goal]) expect(code(await send(web, spec)), spec.action).toEqual([403, "execution_in_flight_or_outcome_unknown"]);
    expect((await effects()).slice(0, 2)).toEqual(afterEffects.slice(0, 2));
    await succeed(createGoal("sys-po06 maal fem"));
    await succeed(LIST_GOALS);
  }, 90_000);

  flow.tenantProbe("hver tenant ser bare egne revisjonsrader og avgjørelser", async () => {
    const res = await send(bWeb, LIST_GOALS);
    expect([res.status, (res.body as { data?: unknown[] }).data]).toEqual([200, []]);
    await until("b decision", async () => ((await decisions(tenantB)).some((row) => row["action"] === "list_goals") ? true : undefined), 15_000, 200);

    const mine = new Set((await toolAudit(owner)).map((row) => field(row, "audit_id")));
    for (const table of ["audit_events", "policy_decisions", "goals", "tool_executions"]) {
      const seen = await system.rows.visibleTo(tenantB.tenantId, table);
      expect(seen.filter((row) => row["tenant_id"] !== tenantB.tenantId), table).toEqual([]);
    }
    expect((await system.rows.visibleTo(tenantB.tenantId, "audit_events")).filter((row) => mine.has(field(row, "audit_id")))).toEqual([]);
    expect((await system.rows.visibleTo(tenantB.tenantId, "policy_decisions")).length).toBeGreaterThan(0);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events", "policy_decisions"]));
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 60_000);
});
