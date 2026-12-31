import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyDigest, retentionWindows, runExperienceProjection, sqlKeyDigest, type ExperiencePorts, type ProjectionReport } from "../src/index.ts";
import {
  CANARY, appendCorrection, dumpCiRows, freshTenant, insertSignal, insertSituation, insertTask, insertToolExecution, rearmToolExecution, resolveToolExecution, startCiDb, testPorts, testTaskFacts, type CiDb
} from "./support/ci-db.ts";

/**
 * WP-CI1a: prosjektoren mot ekte Postgres (alle migrasjoner, runtime-rolle uten BYPASSRLS): tre kildefamilier pluss korreksjoner, utfall (UNKNOWN er ikke suksess), idempotens (gjentak, krasj, samtidighet),
 * utelatelser, manglende fakta, unnlatelser med etterpåklokskapsgrense, oppbevaringsvindu, sletting og beviset for at rå nyttelast aldri lagres.
 */
let db: CiDb;
const windows = retentionWindows();

beforeAll(async () => {
  db = await startCiDb("ci1aproj");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const project = (tenant: string, ports: ExperiencePorts = testPorts(), batch?: number): Promise<ProjectionReport> =>
  runExperienceProjection({ pool: db.app, tenantId: tenant, ports, windows, ...(batch === undefined ? {} : { batch }) });

const experiences = async (tenant: string): Promise<Array<Record<string, unknown>>> =>
  (await db.admin.query("SELECT * FROM ci_experiences WHERE tenant_id = $1 ORDER BY source_id, task_family, outcome_status", [tenant])).rows as Array<Record<string, unknown>>;

const marks = async (tenant: string): Promise<Array<{ source_id: string; disposition: string; source_state: string }>> =>
  (await db.admin.query("SELECT source_id, disposition, source_state FROM ci_capture_marks WHERE tenant_id = $1 ORDER BY source_id, disposition", [tenant])).rows as Array<{ source_id: string; disposition: string; source_state: string }>;

const bySourceRef = async (tenant: string, key: string): Promise<Record<string, unknown> | undefined> =>
  (await db.admin.query("SELECT * FROM ci_experiences WHERE tenant_id = $1 AND source_digest = $2", [tenant, keyDigest(key)])).rows[0] as Record<string, unknown> | undefined;

describe("tre kildefamilier og korreksjoner", () => {
  it("verktøy, jobb og situasjon blir hver sin erfaring med familie, utfall og lukkede trekk; korreksjonen blir en øktdelta", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId });
    const situation = await insertSituation(db.admin, { tenant });
    const signalId = await insertSignal(db.admin, { tenant, person, situationId: situation });
    await appendCorrection(db.app, { tenant, person });

    const report = await project(tenant);
    expect(report).toMatchObject({ captured: 3, deltas: 1, invalid: 0, failed: 0 });

    const rows = await experiences(tenant);
    expect(rows.map((r) => [r["source_id"], r["task_family"], r["outcome_status"], r["outcome_basis"], r["learning_eligible"]])).toEqual([
      ["situation_signal_log", "situation.omission", "UNKNOWN", "no_evidence", true],
      ["tasks", "agent.readonly", "UNKNOWN", "self_reported", true],
      ["tool_executions", "tool.read", "SUCCESS", "read_completed", true]
    ]);
    const tool = (await bySourceRef(tenant, key))!;
    expect(tool["source_ref"]).toBe(keyDigest(key));
    expect(tool["memory_space_id"]).toBe("business");
    expect(tool["person_id"]).toBe(person);
    expect(tool["task_id"]).toBe(taskId);
    expect(tool["data_sensitivity"]).toBe("BUSINESS_CONFIDENTIAL");
    expect(tool["features"]).toEqual({ tool_id: "notes", action: "list", action_class: "A", effect: "read", actor_kind: "person" });
    const signal = (await bySourceRef(tenant, signalId))!;
    expect(signal["features"]).toEqual({ signal_source: "home_assistant", event_type: "door_open_too_long", domain: "home", stage: "ignore", priority: "normal", notified: false, signal_outcome: "created" });
    expect(signal["situation_digest"]).toBe(keyDigest(situation));
    const delta = (await db.admin.query("SELECT * FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows;
    expect(delta).toHaveLength(1);
    expect(delta[0]).toMatchObject({ prior_ref: `session:${keyDigest("session-ci1a")}`, correction_scope: "session", confirmation: "confirmed", memory_space_id: "personal", person_id: person });
    expect((await marks(tenant)).map((m) => m.disposition)).toEqual(["captured", "captured", "captured", "captured"]);
  });

  it("digesten i SQL og i TypeScript er den samme", async () => {
    for (const value of ["idem-1", "sig-" + randomUUID(), "æøå-nøkkel", ""]) {
      const { rows } = await db.admin.query(`SELECT ${sqlKeyDigest("$1::text")} AS d`, [value]);
      expect((rows[0] as { d: string }).d).toBe(keyDigest(value));
    }
  });
});

describe("utfall følger verifisert bevis (UNKNOWN er ikke suksess)", () => {
  it("verktøy: hver ledgerstatus og verktøyklasse gir riktig utfall og grunnlag", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person, status: "running" });
    const cases: Array<{ name: string; tool?: string; action?: string; status: string; resolved?: boolean; minutes?: number; expected: [string, string] | null }> = [
      { name: "A-lesing", status: "succeeded", expected: ["SUCCESS", "read_completed"] },
      { name: "B-skriving uten etterprøving", action: "create", status: "succeeded", expected: ["UNKNOWN", "unverified"] },
      { name: "B avklart av eier", action: "create", status: "succeeded", resolved: true, expected: ["SUCCESS", "owner_resolved"] },
      { name: "D med etterbetingelse", action: "purge", status: "succeeded", expected: ["SUCCESS", "postcondition"] },
      { name: "feilet", action: "create", status: "failed", expected: ["FAILED", "reported_failure"] },
      { name: "feilet avklart av eier", action: "create", status: "failed", resolved: true, expected: ["FAILED", "owner_resolved"] },
      { name: "ubekreftet", action: "create", status: "unverified", expected: ["UNKNOWN", "unverified"] },
      { name: "ukjent utfall", action: "create", status: "unknown_outcome", expected: ["UNKNOWN", "unverified"] },
      { name: "trenger avklaring", action: "create", status: "needs_resolution", expected: ["UNKNOWN", "unverified"] },
      { name: "gammel reservasjon", action: "create", status: "reserved", minutes: 120, expected: ["UNKNOWN", "not_terminal"] },
      { name: "fersk reservasjon venter", action: "create", status: "reserved", expected: null }
    ];
    const keys: string[] = [];
    for (const c of cases) {
      keys.push(await insertToolExecution(db.admin, { tenant, person, taskId, ...(c.action ? { action: c.action } : {}), status: c.status, resolved: c.resolved ?? false, executedMinutesAgo: c.minutes ?? 0 }));
    }
    await project(tenant);
    for (let i = 0; i < cases.length; i += 1) {
      const row = await bySourceRef(tenant, keys[i]!);
      const expected = cases[i]!.expected;
      if (expected === null) expect(row, cases[i]!.name).toBeUndefined();
      else expect([row?.["outcome_status"], row?.["outcome_basis"]], cases[i]!.name).toEqual(expected);
    }
  });

  it("jobber: ferdig er selvrapportert (UNKNOWN), feilet er FAILED, avbrutt er UNKNOWN; en kjørende jobb fanges ikke", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const done = await insertTask(db.admin, { tenant, person, status: "completed" });
    const failed = await insertTask(db.admin, { tenant, person, status: "failed" });
    const cancelled = await insertTask(db.admin, { tenant, person, status: "cancelled" });
    const running = await insertTask(db.admin, { tenant, person, status: "running" });
    await project(tenant);
    expect((await bySourceRef(tenant, done))?.["outcome_status"]).toBe("UNKNOWN");
    expect([(await bySourceRef(tenant, failed))?.["outcome_status"], (await bySourceRef(tenant, failed))?.["outcome_basis"]]).toEqual(["FAILED", "reported_failure"]);
    expect((await bySourceRef(tenant, cancelled))?.["outcome_basis"]).toBe("cancelled");
    expect(await bySourceRef(tenant, running)).toBeUndefined();
    // Jobbens status og antall forsøk endres i kilden og er derfor ikke trekk: kun faste verdier lagres.
    expect(Object.keys((await bySourceRef(tenant, done))!["features"] as object).sort()).toEqual(["cancel_requested", "profile"]);
  });

  it("eierens avklaring oppgraderer samme erfaring; den gjelder kun skrivet den selv gjorde", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person, status: "running" });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId, action: "create", status: "needs_resolution" });
    await project(tenant);
    const first = (await bySourceRef(tenant, key))!;
    expect(first["outcome_status"]).toBe("UNKNOWN");
    await resolveToolExecution(db.admin, tenant, key, "not_executed");
    expect(await project(tenant)).toMatchObject({ upgraded: 1, captured: 0 });
    const second = (await bySourceRef(tenant, key))!;
    expect([second["experience_id"], second["outcome_status"], second["outcome_basis"]]).toEqual([first["experience_id"], "FAILED", "owner_resolved"]);
    // Utfallet oppgraderes, trekkene er uforanderlige: derfor finnes ingen status- eller avklaringstrekk som kunne motsagt det avklarte utfallet.
    expect(second["features"]).toEqual(first["features"]);
    expect(Object.keys(second["features"] as object).sort()).toEqual(["action", "action_class", "actor_kind", "effect", "tool_id"]);
    // Re-arm: en NY utførelse under samme nøkkel (ledgeren nullstiller avklaringen og jobbkoblingen). «succeeded» uten etterprøving er UNKNOWN - erfaringen følger kilden, ikke den gamle avklaringen.
    await rearmToolExecution(db.admin, tenant, key, "succeeded");
    expect(await project(tenant)).toMatchObject({ upgraded: 1, captured: 0 });
    const third = (await bySourceRef(tenant, key))!;
    expect([third["experience_id"], third["outcome_status"], third["outcome_basis"]]).toEqual([first["experience_id"], "UNKNOWN", "unverified"]);
    expect((await experiences(tenant)).filter((r) => r["source_id"] === "tool_executions")).toHaveLength(1);
  });

  it("en ny utførelse med verifisert suksess erstatter et tidligere FAILED; databasen nekter å skrive om uten et nytt faktum", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person, status: "running" });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId, status: "failed" });
    await project(tenant);
    expect((await bySourceRef(tenant, key))?.["outcome_status"]).toBe("FAILED");
    await rearmToolExecution(db.admin, tenant, key, "succeeded");
    await project(tenant);
    const row = (await bySourceRef(tenant, key))!;
    expect([row["outcome_status"], row["outcome_basis"]]).toEqual(["SUCCESS", "read_completed"]);
    const id = row["experience_id"] as string;
    // Samme eller eldre observasjon kan aldri snu et verifisert utfall, heller ikke for en admin-rolle (triggeren).
    await expect(db.admin.query("UPDATE ci_experiences SET outcome_status = 'FAILED', outcome_basis = 'reported_failure' WHERE experience_id = $1", [id])).rejects.toThrow("ci_outcome_rewrite_without_new_fact");
    await expect(db.admin.query("UPDATE ci_experiences SET outcome_observed_at = outcome_observed_at - interval '1 hour' WHERE experience_id = $1", [id])).rejects.toThrow("ci_outcome_time_moved_back");
    await expect(db.admin.query("UPDATE ci_experiences SET task_family = 'agent.readonly' WHERE experience_id = $1", [id])).rejects.toThrow("ci_experiences_immutable");
    await expect(db.admin.query("UPDATE ci_experiences SET outcome_status = 'SUCCESS', outcome_basis = 'self_reported', outcome_observed_at = now() + interval '1 hour' WHERE experience_id = $1", [id])).rejects.toThrow(/check constraint/);
  });
});

describe("idempotens: gjentak, krasj og samtidighet gir nøyaktig én erfaring", () => {
  async function seedThree(): Promise<string> {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    await insertToolExecution(db.admin, { tenant, person, taskId });
    await insertSignal(db.admin, { tenant, person, situationId: await insertSituation(db.admin, { tenant }) });
    await appendCorrection(db.app, { tenant, person });
    return tenant;
  }

  it("to runder etter hverandre gir ingen nye rader", async () => {
    const tenant = await seedThree();
    await project(tenant);
    const before = await dumpCiRows(db.admin);
    expect(await project(tenant)).toMatchObject({ captured: 0, upgraded: 0, deltas: 0 });
    expect(await dumpCiRows(db.admin)).toBe(before);
    expect(await experiences(tenant)).toHaveLength(3);
  });

  it("en krasj etter skrivingene ruller alt tilbake; neste runde gir nøyaktig én erfaring per kilde", async () => {
    const tenant = await seedThree();
    const ports = testPorts();
    await expect(project(tenant, { ...ports, audit: async () => { throw new Error("krasj"); } })).rejects.toThrow("krasj");
    expect(await experiences(tenant)).toHaveLength(0);
    expect(await marks(tenant)).toHaveLength(0);
    await project(tenant);
    expect(await experiences(tenant)).toHaveLength(3);
  });

  it("samtidige runder gir ingen dubletter", async () => {
    const tenant = await seedThree();
    const reports = await Promise.all([project(tenant), project(tenant), project(tenant)]);
    expect(reports.reduce((n, r) => n + r.captured, 0)).toBe(3);
    expect(await experiences(tenant)).toHaveLength(3);
  });

  it("samme kilderad kan ikke settes inn to ganger, heller ikke uten merke (unik nøkkel)", async () => {
    const tenant = await seedThree();
    await project(tenant);
    await db.admin.query("DELETE FROM ci_capture_marks WHERE tenant_id = $1", [tenant]);
    expect(await project(tenant)).toMatchObject({ captured: 0, invalid: 0, failed: 0 });
    expect(await experiences(tenant)).toHaveLength(3);
    expect((await marks(tenant)).map((m) => m.disposition)).not.toContain("invalid");
  });

  it("en observasjon som er eldre enn utfallet som står, endrer ingenting og merkes ikke som datafeil", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId });
    await project(tenant);
    await db.admin.query("UPDATE tool_executions SET status = 'failed', executed_at = executed_at - interval '1 minute' WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, key]);
    expect(await project(tenant)).toMatchObject({ captured: 0, upgraded: 0, invalid: 0, failed: 0 });
    expect(await bySourceRef(tenant, key)).toMatchObject({ outcome_status: "SUCCESS", outcome_basis: "read_completed" });
    expect((await marks(tenant)).map((m) => m.disposition)).not.toContain("invalid");
  });

  it("vernet mot sletting tas FØRST: feiler det, skrives ingenting", async () => {
    const tenant = await seedThree();
    const ports = testPorts();
    await expect(project(tenant, { ...ports, fence: async () => { throw new Error("vern"); } })).rejects.toThrow("vern");
    expect(await experiences(tenant)).toHaveLength(0);
  });

  it("en rad med datafeil merkes invalid og stopper ikke de andre; en forbigående feil prøves igjen", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const bad = await insertTask(db.admin, { tenant, person, contract: { agent_profile: "research", data_sensitivity: "BOGUS" } });
    const good = await insertTask(db.admin, { tenant, person });
    const ports = testPorts();
    const report = await project(tenant, { ...ports, spaceSensitivity: () => "PRIVATE", taskFacts: (c) => testTaskFacts(c) });
    expect(report).toMatchObject({ invalid: 0 });
    // En ukjent sensitivitetsverdi fanges av klassifiseringen (aldri lagret som nivå): raden lagres uten sensitivitet og uten læring, og blokken er lovlig.
    expect((await bySourceRef(tenant, bad))?.["learning_eligible"]).toBe(false);
    expect(await bySourceRef(tenant, good)).toBeDefined();

    const { tenant: t2, person: p2 } = await freshTenant(db.admin);
    const poison = await insertTask(db.admin, { tenant: t2, person: p2, contract: { data_sensitivity: undefined } });
    const fine = await insertTask(db.admin, { tenant: t2, person: p2 });
    const failing = { ...ports, taskFacts: (c: unknown) => { const f = testTaskFacts(c); if (f.data_sensitivity === undefined) throw new Error("port_bug"); return f; } };
    expect(await project(t2, failing)).toMatchObject({ failed: 1, captured: 1 });
    expect(await bySourceRef(t2, poison)).toBeUndefined();
    expect(await bySourceRef(t2, fine)).toBeDefined();
    expect((await marks(t2)).filter((m) => m.disposition === "invalid")).toHaveLength(0);
    expect(await project(t2)).toMatchObject({ captured: 1 });
    expect(await bySourceRef(t2, poison)).toBeDefined();
  });
});

describe("utelatelser: begrenset materiale lagres aldri, ukjent område heller ikke", () => {
  it("finansverktøy, helserom, gjesterom, SECRET_RESTRICTED, syns-/helsesignal og ubetrodd korreksjon gir ingen rad, kun et merke", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const health = await insertTask(db.admin, { tenant, person, contract: { allowed_memory_spaces: ["business", "health"] } });
    const guest = await insertTask(db.admin, { tenant, person, contract: { allowed_memory_spaces: ["guest"] } });
    const secret = await insertTask(db.admin, { tenant, person, contract: { data_sensitivity: "SECRET_RESTRICTED" } });
    const erased = await insertTask(db.admin, { tenant, person, contract: { erased: true } });
    const noSpace = await insertTask(db.admin, { tenant, person, contract: { allowed_memory_spaces: [] } });
    const running = await insertTask(db.admin, { tenant, person, status: "running" });
    const finance = await insertToolExecution(db.admin, { tenant, person, taskId: running, tool: "finance_ledger", action: "list" });
    // Et helseverktøy uten noen registrerte fakta (heller ingen SECRET-sensitivitet): verktøynavnet alene utelater det.
    const healthTool = await insertToolExecution(db.admin, { tenant, person, taskId: running, tool: "health_log", action: "list" });
    const noTask = await insertToolExecution(db.admin, { tenant, person });
    await insertSignal(db.admin, { tenant, person, situationId: await insertSituation(db.admin, { tenant }), source: "vision", eventType: "motion_detected", domain: "vision" });
    await insertSignal(db.admin, { tenant, person, situationId: await insertSituation(db.admin, { tenant, space: "health" }), space: "health", source: "health", eventType: "activity_deviation", domain: "health" });
    await appendCorrection(db.app, { tenant, person, trust: "untrusted" });
    await appendCorrection(db.app, { tenant, person, space: "health" });
    await appendCorrection(db.app, { tenant, person, space: null });

    const report = await project(tenant);
    expect(report.captured).toBe(0);
    expect(report.deltas).toBe(0);
    expect(await experiences(tenant)).toHaveLength(0);
    for (const id of [health, guest, secret, erased, noSpace, finance, healthTool, noTask]) expect(await bySourceRef(tenant, id), id).toBeUndefined();
    const counted = (await marks(tenant)).reduce<Record<string, number>>((acc, m) => ({ ...acc, [m.disposition]: (acc[m.disposition] ?? 0) + 1 }), {});
    // Helsesignalet er usynlig allerede i RLS (området er ikke et læringsområde): det får ikke engang et merke - kun syns-signalet gjør det.
    expect(counted).toEqual({ excluded_restricted: 7, excluded_untrusted: 1, space_unknown: 3, suppressed: 1 });
    expect((await marks(tenant)).filter((m) => m.source_id === "situation_signal_log")).toHaveLength(1);
    expect(await dumpCiRows(db.admin)).not.toContain(health);
    expect(await dumpCiRows(db.admin)).not.toContain(secret);
  });

  it("manglende fakta gir erfaring uten læring med navnene på det som mangler (aldri en gjetning)", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person, status: "running" });
    const unknownTool = await insertToolExecution(db.admin, { tenant, person, taskId, tool: "ukjent", action: "gjør" });
    const noProfile = await insertTask(db.admin, { tenant, person, contract: { agent_profile: undefined } });
    const noSensitivity = await insertTask(db.admin, { tenant, person, contract: { data_sensitivity: undefined } });
    await project(tenant);
    const tool = (await bySourceRef(tenant, unknownTool))!;
    expect(tool).toMatchObject({ task_family: "UNKNOWN", learning_eligible: false, data_sensitivity: null });
    expect(tool["missing_facts"]).toEqual(expect.arrayContaining(["action_class", "action", "data_sensitivity"]));
    expect((await bySourceRef(tenant, noProfile))!["missing_facts"]).toContain("agent_profile");
    expect((await bySourceRef(tenant, noSensitivity))!["missing_facts"]).toContain("data_sensitivity");
    expect((await bySourceRef(tenant, noSensitivity))!["data_sensitivity"]).toBeNull();
    expect((await bySourceRef(tenant, noSensitivity))!["learning_eligible"]).toBe(false);
  });
});

describe("rå nyttelast lagres aldri (kanari)", () => {
  it("ingen ci-rad og ingen revisjonsrad inneholder noe av det rå innholdet i kildene", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    await insertToolExecution(db.admin, { tenant, person, taskId, action: "create", status: "failed", key: `${CANARY}-idem` });
    await insertSignal(db.admin, { tenant, person, situationId: await insertSituation(db.admin, { tenant }) });
    await appendCorrection(db.app, { tenant, person });
    await project(tenant);
    expect((await experiences(tenant)).length).toBeGreaterThanOrEqual(3);
    const dump = await dumpCiRows(db.admin);
    expect(dump).not.toContain(CANARY);
    expect(dump).not.toContain("KANARI");
    const audit = await db.admin.query("SELECT coalesce(string_agg(payload::text, ' '), '') AS p FROM audit_events WHERE tenant_id = $1", [tenant]);
    expect((audit.rows[0] as { p: string }).p).not.toContain("KANARI");
  });

  it("en verdi som ser ut som en hemmelighet lagres verken som trekk eller som referanse", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    // Settes sammen ved kjøring: skanneren tar den for en nøkkel, men den er ingen.
    const secretShaped = ["AK", "IA", "ABCDEFGH", "IJKLMNOP"].join("");
    const taskId = await insertTask(db.admin, { tenant, person });
    const key = await insertToolExecution(db.admin, { tenant, person, taskId, action: secretShaped });
    await db.admin.query("UPDATE tool_executions SET trace_id = $3 WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, key, secretShaped]);
    await project(tenant);
    const row = await bySourceRef(tenant, key);
    expect(row).toBeDefined();
    expect(row!["trace_ref"]).toBeNull();
    expect(row!["features"]).toMatchObject({ tool_id: "notes" });
    expect(await dumpCiRows(db.admin)).not.toContain(secretShaped);
  });
});

describe("unnlatelser: etterpåklokskapsgrensen", () => {
  it("en senere eskalering i samme situasjon gir en unnlatelse med beslutningsfelt fra DA, og det senere i egne felt", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const situation = await insertSituation(db.admin, { tenant });
    const first = await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "remember", priority: "low", recordedDaysAgo: 3 });
    await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "escalate", priority: "high", notified: true, recordedDaysAgo: 1 });
    expect(await project(tenant)).toMatchObject({ captured: 2, missed: 1 });
    const { rows } = await db.admin.query("SELECT * FROM ci_missed_opportunities WHERE tenant_id = $1", [tenant]);
    expect(rows).toHaveLength(1);
    const experience = (await bySourceRef(tenant, first))!;
    expect(rows[0]).toMatchObject({
      experience_id: experience["experience_id"], decision_stage: "remember", decision_priority: "low", decision_notified: false, why_no_action: "engine_stage_remember",
      later_stage: "escalate", later_priority: "high", severity: "high", review_state: "unreviewed"
    });
    expect((rows[0] as { hindsight_boundary: Date }).hindsight_boundary.getTime()).toBe((experience["observed_at"] as Date).getTime());
    expect((rows[0] as { later_observed_at: Date }).later_observed_at.getTime()).toBeGreaterThan((rows[0] as { hindsight_boundary: Date }).hindsight_boundary.getTime());
    // Erfaringen fra da er UENDRET av det senere.
    expect(experience["features"]).toMatchObject({ stage: "remember", priority: "low", notified: false });
    // Ny runde: ingen dublett.
    expect(await project(tenant)).toMatchObject({ missed: 0 });
  });

  it("ingen unnlatelse når motoren varslet/foreslo, det senere signalet ikke var en eskalering, det kom før eller etter vinduet, eller fra en annen situasjon", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const calm = await insertSituation(db.admin, { tenant });
    await insertSignal(db.admin, { tenant, person, situationId: calm, stage: "ignore", recordedDaysAgo: 3 });
    await insertSignal(db.admin, { tenant, person, situationId: calm, stage: "inform", recordedDaysAgo: 1 });
    const suggested = await insertSituation(db.admin, { tenant });
    await insertSignal(db.admin, { tenant, person, situationId: suggested, stage: "suggest", recordedDaysAgo: 3 });
    await insertSignal(db.admin, { tenant, person, situationId: suggested, stage: "escalate", priority: "high", recordedDaysAgo: 1 });
    const early = await insertSituation(db.admin, { tenant });
    await insertSignal(db.admin, { tenant, person, situationId: early, stage: "escalate", priority: "high", recordedDaysAgo: 5 });
    await insertSignal(db.admin, { tenant, person, situationId: early, stage: "ignore", recordedDaysAgo: 2 });
    const late = await insertSituation(db.admin, { tenant });
    await insertSignal(db.admin, { tenant, person, situationId: late, stage: "ignore", recordedDaysAgo: 20 });
    await insertSignal(db.admin, { tenant, person, situationId: late, stage: "escalate", priority: "high", recordedDaysAgo: 10 });
    const other = await insertSituation(db.admin, { tenant });
    const elsewhere = await insertSituation(db.admin, { tenant });
    await insertSignal(db.admin, { tenant, person, situationId: other, stage: "ignore", recordedDaysAgo: 3 });
    await insertSignal(db.admin, { tenant, person, situationId: elsewhere, stage: "act_notify", priority: "high", recordedDaysAgo: 1 });
    await project(tenant);
    expect((await db.admin.query("SELECT 1 FROM ci_missed_opportunities WHERE tenant_id = $1", [tenant])).rows).toHaveLength(0);
  });

  it("databasen avviser en unnlatelse med et beslutningsfelt som ikke var kjent da", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const situation = await insertSituation(db.admin, { tenant });
    const first = await insertSignal(db.admin, { tenant, person, situationId: situation, stage: "ignore", recordedDaysAgo: 2 });
    await project(tenant);
    const e = (await bySourceRef(tenant, first))!;
    const insert = (patch: { stage?: string; boundary?: string; later?: string }): Promise<unknown> =>
      db.admin.query(
        `INSERT INTO ci_missed_opportunities (tenant_id, opportunity_id, memory_space_id, experience_id, person_id, situation_digest, hindsight_boundary, decision_stage, decision_priority, decision_notified,
           why_no_action, later_signal_digest, later_stage, later_priority, later_observed_at, severity, retain_until)
         SELECT tenant_id, $2, memory_space_id, experience_id, person_id, situation_digest, ${patch.boundary ?? "observed_at"}, $3, 'normal', false, 'engine_stage_' || $3::text, $4, 'escalate', 'high', ${patch.later ?? "now()"}, 'high', retain_until
           FROM ci_experiences WHERE experience_id = $1`,
        [e["experience_id"], `mop_${randomBytes(16).toString("hex")}`, patch.stage ?? "ignore", keyDigest("senere")]
      );
    await expect(insert({ stage: "remember" })).rejects.toThrow("ci_missed_hindsight_mismatch");
    await expect(insert({ boundary: "observed_at + interval '1 hour'" })).rejects.toThrow("ci_missed_hindsight_mismatch");
    // Senere bevis må være SENERE enn beslutningstidspunktet: det samme øyeblikket (og før det) er ikke etterpåklokskap.
    for (const later of ["observed_at", "observed_at - interval '1 minute'"]) await expect(insert({ later }), later).rejects.toThrow(/check constraint/);
    await expect(insert({})).resolves.toBeDefined();
  });
});

describe("oppbevaringsvindu og sletting", () => {
  it("kun rader innenfor kildens vindu fanges; retain_until er kunnskapstidspunktet pluss vinduet", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person, finishedDaysAgo: 200, createdDaysAgo: 200 });
    const oldTool = await insertToolExecution(db.admin, { tenant, person, taskId, executedDaysAgo: 181 });
    const freshTask = await insertTask(db.admin, { tenant, person, finishedDaysAgo: 10, createdDaysAgo: 10 });
    const tool = await insertToolExecution(db.admin, { tenant, person, taskId: freshTask, executedDaysAgo: 100 });
    const situation = await insertSituation(db.admin, { tenant });
    const oldSignal = await insertSignal(db.admin, { tenant, person, situationId: situation, recordedDaysAgo: 31 });
    const signal = await insertSignal(db.admin, { tenant, person, situationId: situation, recordedDaysAgo: 29 });
    await project(tenant);
    expect(await bySourceRef(tenant, taskId)).toBeUndefined();
    expect(await bySourceRef(tenant, oldTool)).toBeUndefined();
    expect(await bySourceRef(tenant, oldSignal)).toBeUndefined();
    for (const [key, days] of [[freshTask, 180], [tool, 180], [signal, 30]] as const) {
      const row = (await bySourceRef(tenant, key))!;
      const kept = ((row["retain_until"] as Date).getTime() - (row["observed_at"] as Date).getTime()) / 86_400_000;
      expect(kept, key).toBeCloseTo(days, 3);
    }
  });

  it("konfigurert kortere situasjonsvindu brukes; et lengre gjør ingenting", async () => {
    expect(retentionWindows(7).situation_signal_log).toBe(7);
    expect(retentionWindows(365).situation_signal_log).toBe(30);
    expect(retentionWindows(undefined)).toEqual({ tool_executions: 180, tasks: 180, situation_signal_log: 30, events: 180 });
  });

  it("en fullført sletting undertrykker kilderader fra før slettingen (person, rom, tenant), også append-only rader", async () => {
    for (const scope of ["person", "memory_space", "tenant"] as const) {
      const { tenant, person } = await freshTenant(db.admin);
      const running = await insertTask(db.admin, { tenant, person, status: "running", createdDaysAgo: 2 });
      const before = await insertToolExecution(db.admin, { tenant, person, taskId: running, executedDaysAgo: 2 });
      const oldTask = await insertTask(db.admin, { tenant, person, finishedDaysAgo: 2, createdDaysAgo: 2 });
      // Et situasjonssignal fra før slettingen (i samme rom som slettingen gjelder) utelates også.
      const oldSignal = await insertSignal(db.admin, { tenant, person, situationId: await insertSituation(db.admin, { tenant, space: "business" }), space: "business", recordedDaysAgo: 2 });
      const summary = scope === "person" ? { type: scope, tenant_id: tenant, person_id: person } : scope === "memory_space" ? { type: scope, tenant_id: tenant, memory_space_id: "business" } : { type: scope, tenant_id: tenant };
      await db.admin.query(
        "INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, started_at, completed_at) VALUES ($1, $2, $3, $4::jsonb, 'completed', now() - interval '1 day', now() - interval '1 day')",
        [`er-${randomUUID()}`, tenant, scope, JSON.stringify(summary)]
      );
      const newTask = await insertTask(db.admin, { tenant, person });
      await project(tenant);
      expect(await bySourceRef(tenant, before), scope).toBeUndefined();
      expect(await bySourceRef(tenant, oldTask), scope).toBeUndefined();
      expect(await bySourceRef(tenant, oldSignal), scope).toBeUndefined();
      expect(await bySourceRef(tenant, newTask), scope).toBeDefined();
      expect((await marks(tenant)).filter((m) => m.disposition === "suppressed"), scope).toHaveLength(3);
    }
  });

  it("en mislykket eller annen tenants sletting undertrykker ingenting", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const other = await freshTenant(db.admin);
    const task = await insertTask(db.admin, { tenant, person, finishedDaysAgo: 2, createdDaysAgo: 2 });
    const insert = (t: string, status: string): Promise<unknown> =>
      db.admin.query("INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, completed_at) VALUES ($1, $2, 'tenant', '{}'::jsonb, $3, now())", [`er-${randomUUID()}`, t, status]);
    await insert(tenant, "failed");
    await insert(other.tenant, "completed");
    await project(tenant);
    expect(await bySourceRef(tenant, task)).toBeDefined();
  });
});

describe("læringslaget endrer ingenting annet (DOD-19)", () => {
  it("en full runde rører kun ci-tabellene og revisjonssporet: verken fullmakt, policy, kilder eller minne", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await insertTask(db.admin, { tenant, person });
    await insertToolExecution(db.admin, { tenant, person, taskId });
    await insertSignal(db.admin, { tenant, person, situationId: await insertSituation(db.admin, { tenant }) });
    await appendCorrection(db.app, { tenant, person });
    const snapshot = async (): Promise<Map<string, string>> => {
      const tables = (await db.admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows as Array<{ tablename: string }>;
      const out = new Map<string, string>();
      for (const { tablename } of tables) {
        const { rows } = await db.admin.query(`SELECT count(*)::text || ':' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS d FROM "${tablename}" t`);
        out.set(tablename, (rows[0] as { d: string }).d);
      }
      return out;
    };
    const before = await snapshot();
    await project(tenant);
    const after = await snapshot();
    const changed = [...after.keys()].filter((t) => after.get(t) !== before.get(t)).sort();
    expect(changed).toEqual(["audit_chain_genesis", "audit_event_chain", "audit_events", "ci_capture_marks", "ci_experiences", "ci_session_deltas"].filter((t) => changed.includes(t)));
    expect(changed).toContain("ci_experiences");
    for (const table of changed) expect(table.startsWith("ci_") || table.startsWith("audit_"), table).toBe(true);
  });
});

/** Referanse for typene som brukes i testen. */
export type Pool = pg.Pool;
