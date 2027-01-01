import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataSensitivity } from "@jarvis/contracts";
import { lockErasureFenceForErasure } from "@jarvis/core";
import {
  detectGaps, dismissGap, insertGap, listGaps, markGapRouted, parseGapListFilter, runKnowledgeGapDetection, sweepKnowledgeGaps, withGapTransaction, GAP_SPACES,
  type ExpertRouterPort, type ExpertRouteRequest, type DetectionReport, type GapRecord, type SignalLimits
} from "../src/index.ts";
import {
  completedErasure, DAY, freshOrg, HOUR, insertKnowledgeNeeded, insertSyncedDocument, insertSyncState, insertTask, insertToolExecution, markInvalid, markSynced, MINUTE, NOW, rows, startGapDb, TASK_CANARY, testPorts, type GapDb, type Org
} from "./support/gap-db.ts";

/**
 * WP-JX7a: kunnskapshullene mot ekte Postgres (runtime-rollen, RLS FORCE): signaler -> gap, dedupe, port, avvisning, utløp, sletting, isolasjon og databasens egne vern. Klokken er injisert (fast NOW).
 */
let db: GapDb;

beforeAll(async () => {
  db = await startGapDb("jx7a");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const detect = (org: Org, options: { now?: number; router?: ExpertRouterPort; limits?: SignalLimits; log?: (line: string) => void } = {}): Promise<DetectionReport> =>
  runKnowledgeGapDetection({
    pool: db.app, tenantId: org.tenant, ownerPersonId: org.person, now: () => options.now ?? NOW, ports: testPorts(),
    ...(options.router ? { router: options.router } : {}), ...(options.limits ? { limits: options.limits } : {}), log: options.log ?? (() => undefined)
  });

const listAll = (org: Org): Promise<GapRecord[]> => listGaps(db.app, org.tenant, { limit: 200 });

/** Kjører i en app-rolle-transaksjon med valgt kontekst og RULLER ALLTID tilbake. */
async function asApp<T>(tenant: string | null, spaces: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.app.connect();
  try {
    await client.query("BEGIN");
    if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    if (spaces !== null) await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** Alle signalslagene i én tenant, med en kanari i alt som ikke får komme videre. */
async function seedSignals(org: Org): Promise<void> {
  await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:synthetic-a", trigger: "practice_gap", impact: "high", urgency: "blocking", taskId: "task-producer" });
  for (let i = 0; i < 3; i += 1) {
    const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home"], status: "completed" });
    await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, executedAt: NOW - (i + 1) * MINUTE });
    await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["business"], finishedAt: NOW - (i + 1) * HOUR });
  }
  await insertSyncState(db.admin, { tenant: org.tenant, instance: "/synthetic/invalidated", kind: "listing_cursor", invalidatedAt: NOW - 30 * HOUR });
  await insertSyncState(db.admin, { tenant: org.tenant, space: "project", instance: "/synthetic/stale", watermarkAt: NOW - 20 * DAY });
}

describe("WP-JX7a: signaler -> gap", () => {
  it("alle signalslagene gir ett hull hver, fullt merket, uten tekst fra kildene", async () => {
    const org = await freshOrg(db.admin);
    await seedSignals(org);
    const report = await detect(org);
    expect(report).toMatchObject({ inserted: 5, duplicates: 0, failed: 0, routed: 0, router_errors: 0, invalid: 0, truncated: 0, erased: 0 });
    const stored = await rows(db.admin, org.tenant);
    expect(stored.map((r) => r["source_kind"]).sort()).toEqual([
      "knowledge_needed_event", "knowledge_source_invalidated", "knowledge_source_stale", "repeated_task_failure", "repeated_tool_failure"
    ]);
    for (const row of stored) {
      expect(row["tenant_id"]).toBe(org.tenant);
      expect(row["person_id"]).toBe(org.person);
      expect(GAP_SPACES).toContain(row["memory_space_id"]);
      expect(row["task_id"] ?? row["session_id"]).not.toBeNull();
      expect(row["status"]).toBe("open");
      expect(row["ex_ref"]).toBeNull();
      expect((row["created_at"] as Date).getTime()).toBe(NOW);
      expect((row["expires_at"] as Date).getTime()).toBe(NOW + 30 * DAY);
    }
    const byKind = Object.fromEntries(stored.map((r) => [r["source_kind"] as string, r]));
    expect(byKind["knowledge_needed_event"]).toMatchObject({ memory_space_id: "personal", trigger_kind: "practice_gap", impact: "high", urgency: "blocking", question_ref: "kq:synthetic-a", session_id: "session-producer", task_id: "task-producer" });
    expect(byKind["repeated_tool_failure"]).toMatchObject({ memory_space_id: "home", trigger_kind: "task_failure", sensitivity: "PRIVATE" });
    expect(byKind["repeated_task_failure"]).toMatchObject({ memory_space_id: "business", scope: "company", sensitivity: "BUSINESS_CONFIDENTIAL" });
    expect(byKind["knowledge_source_stale"]).toMatchObject({ memory_space_id: "project", impact: "low", urgency: "routine", scope: "company" });
    const dumped = JSON.stringify(stored);
    expect(dumped).not.toContain(TASK_CANARY);
    expect(dumped).not.toContain("/synthetic/");
    const audit = await db.admin.query("SELECT type, payload, person_id, actor_kind, session_id FROM audit_events WHERE tenant_id = $1 AND type LIKE 'knowledge_gap.%'", [org.tenant]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ type: "knowledge_gap.detected", person_id: "system", actor_kind: "system", payload: { inserted: 5 } });
    expect(audit.rows[0].session_id).toMatch(/^kgsweep_/);
    expect(JSON.stringify(audit.rows)).not.toContain("synthetic-a");
  });

  it("en ny runde over de samme signalene gir ingen nye rader, og samme spørsmål to ganger gir én rad", async () => {
    const org = await freshOrg(db.admin);
    await seedSignals(org);
    expect((await detect(org)).inserted).toBe(5);
    const second = await detect(org, { now: NOW + MINUTE });
    expect(second).toMatchObject({ inserted: 0, failed: 0 });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:synthetic-a", recordedAt: NOW + MINUTE });
    const third = await detect(org, { now: NOW + 2 * MINUTE });
    expect(third.inserted).toBe(0);
    expect(third.duplicates).toBeGreaterThan(0);
    expect((await rows(db.admin, org.tenant)).filter((r) => r["source_kind"] === "knowledge_needed_event")).toHaveLength(1);
  });

  it("ubetrodde hendelser, helse/gjesterom og ukjent rom leses aldri inn", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, trust: "untrusted" });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, space: "health" });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, space: "guest" });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, space: null });
    const report = await detect(org);
    expect(report).toMatchObject({ facts: 0, inserted: 0 });
    expect(await rows(db.admin, org.tenant)).toEqual([]);
  });

  it("helse- eller gjesterom i jobbens romliste utelater verktøy- og jobbfeilene", async () => {
    const org = await freshOrg(db.admin);
    for (let i = 0; i < 3; i += 1) {
      const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home", "health"] });
      await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId });
      await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["guest"] });
    }
    await insertSyncState(db.admin, { tenant: org.tenant, space: "health", invalidatedAt: NOW - 30 * HOUR, kind: "listing_cursor" });
    const report = await detect(org);
    expect(report.inserted).toBe(0);
    expect(report.skipped.restricted_space).toBeGreaterThan(0);
  });

  it("gjesterom i romlista vinner over et ordinært rom (verktøy- og jobbfeil utelates, aldri flyttet til det andre rommet)", async () => {
    const org = await freshOrg(db.admin);
    for (let i = 0; i < 3; i += 1) {
      const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home", "guest"], status: "completed" });
      await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId });
      await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["personal", "guest"] });
    }
    const report = await detect(org);
    expect(report).toMatchObject({ inserted: 0 });
    expect(report.skipped.restricted_space).toBe(6);
  });

  it("finansverktøy, ukjent verktøy, slettede jobber og feil uten rom utelates", async () => {
    const org = await freshOrg(db.admin);
    for (let i = 0; i < 3; i += 1) {
      const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["business"], status: "completed" });
      await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, tool: "finance_ledger", action: "list" });
      await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, tool: "unknown_tool", action: "run" });
      await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId: null });
      await insertTask(db.admin, { tenant: org.tenant, person: org.person, erased: true });
    }
    const report = await detect(org);
    expect(report.inserted).toBe(0);
    expect(report.skipped.restricted_sensitivity).toBeGreaterThan(0);
    expect(report.skipped.unknown_tool).toBeGreaterThan(0);
    expect(report.skipped.unknown_space).toBeGreaterThan(0);
  });

  it("avbrutte kall (aldri sendt) og rader eieren har avgjort teller ikke som verktøyfeil; en ekte feil gjør det", async () => {
    const org = await freshOrg(db.admin);
    const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home"], status: "completed" });
    for (const reason of ["recheck_kill_switch", "rearm_preflight_invalid:state", "pre_invoke_error", "class_c_preflight_missing"]) {
      for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, reason });
    }
    for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, reason: "postcondition_unverified:tool_timeout_outcome_unknown", resolvedAt: NOW - MINUTE });
    expect(await detect(org)).toMatchObject({ facts: 0, inserted: 0 });
    for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, reason: "tool_failed:connect ECONNREFUSED" });
    expect(await detect(org, { now: NOW + MINUTE })).toMatchObject({ inserted: 1 });
  });

  it("verktøyfeil i en jobb med strengere eller ukjent sensitivitet følger jobben: SECRET_RESTRICTED og ukjent utelates", async () => {
    const org = await freshOrg(db.admin);
    const seed = async (spaces: string[], sensitivity: DataSensitivity | undefined, tool: string): Promise<void> => {
      const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces, status: "completed", ...(sensitivity ? { sensitivity } : {}) });
      for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, tool });
    };
    await seed(["home"], "SECRET_RESTRICTED", "home_secret");
    await seed(["home"], "BUSINESS_CONFIDENTIAL", "home_confidential");
    const report = await detect(org);
    expect(report).toMatchObject({ inserted: 1 });
    expect(report.skipped.restricted_sensitivity).toBe(3);
    expect(await rows(db.admin, org.tenant)).toMatchObject([{ memory_space_id: "home", sensitivity: "BUSINESS_CONFIDENTIAL" }]);
    // Uleselig jobbsensitivitet (porten svarer undefined): utelates, aldri gjettet.
    const unknown = await freshOrg(db.admin);
    const taskId = await insertTask(db.admin, { tenant: unknown.tenant, person: unknown.person, spaces: ["home"], status: "completed" });
    for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: unknown.tenant, person: unknown.person, taskId });
    const skipped = await runKnowledgeGapDetection({ pool: db.app, tenantId: unknown.tenant, ownerPersonId: unknown.person, now: () => NOW, ports: testPorts({ taskSensitivity: () => undefined }), log: () => undefined });
    expect(skipped).toMatchObject({ inserted: 0 });
    expect(skipped.skipped.unknown_sensitivity).toBe(3);
  });

  it("et verktøyspor fra «system» tilskrives jobbens eier, så personsletting treffer det", async () => {
    const org = await freshOrg(db.admin);
    const member = `kg-m-${org.person.slice(-6)}`;
    await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'M')", [member]);
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [member, org.tenant]);
    const taskId = await insertTask(db.admin, { tenant: org.tenant, person: member, spaces: ["home"], status: "completed" });
    for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: "system", taskId });
    expect(await detect(org)).toMatchObject({ inserted: 1 });
    expect(await rows(db.admin, org.tenant)).toMatchObject([{ person_id: member }]);
  });

  it("en idempotensnøkkel med fritekst teller, og teksten når aldri hullet", async () => {
    const org = await freshOrg(db.admin);
    const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home"], status: "completed" });
    for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, key: `fri tekst nøkkel ${i} ${TASK_CANARY}` });
    expect(await detect(org)).toMatchObject({ inserted: 1 });
    expect(JSON.stringify(await rows(db.admin, org.tenant))).not.toContain("fri tekst");
  });

  it("kun feil teller: lykkede, reserverte og uverifiserte utførelser og ikke-feilede jobber gir aldri et hull", async () => {
    const org = await freshOrg(db.admin);
    for (const status of ["succeeded", "reserved", "unverified"]) {
      const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home"], status: "completed" });
      for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, status });
    }
    for (const status of ["created", "running", "paused", "cancelled"]) {
      for (let i = 0; i < 3; i += 1) await insertTask(db.admin, { tenant: org.tenant, person: org.person, status });
    }
    expect(await detect(org)).toMatchObject({ facts: 0, inserted: 0 });
    expect(await rows(db.admin, org.tenant)).toEqual([]);
  });

  it("hendelser som aldri gir en egen rad (duplikater, ugyldige) kan ikke skyve et nyere signal ut, uansett hvor mange de er", async () => {
    const org = await freshOrg(db.admin);
    const limits: SignalLimits = { events: 2, tool_failures: 10, task_failures: 10, sources: 10 };
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:dup", recordedAt: NOW - 6 * HOUR });
    expect((await detect(org, { limits })).inserted).toBe(1);
    for (let i = 1; i <= 4; i += 1) await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:dup", recordedAt: NOW - (6 - i) * HOUR + MINUTE });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, payload: { trigger: "capture_gap" }, recordedAt: NOW - 90 * MINUTE });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:new", recordedAt: NOW - HOUR });
    expect(await detect(org, { now: NOW + MINUTE, limits })).toMatchObject({ facts: 5, invalid: 1, inserted: 1, truncated: 0 });
    expect((await rows(db.admin, org.tenant)).map((r) => r["question_ref"]).sort()).toEqual(["kq:dup", "kq:new"]);
  });

  it("sidegrensen meldes som avkortet, og sidemarkøren tåler like og tettliggende tidspunkter (mikrosekunder)", async () => {
    const second = new Date(NOW - HOUR).toISOString().slice(0, 19).replace("T", " ");
    const seeded = async (): Promise<Org> => {
      const org = await freshOrg(db.admin);
      for (const [i, fraction] of [".000100", ".000100", ".000300", ".000700"].entries()) {
        await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: `kq:page-${i}`, recordedText: `${second}${fraction}+00` });
      }
      return org;
    };
    const paged: SignalLimits = { events: 1, tool_failures: 10, task_failures: 10, sources: 10 };
    // Én rad per side: de to like tidspunktene skilles av event_id, så ingen hoppes over.
    const whole = await seeded();
    expect(await detect(whole, { limits: paged })).toMatchObject({ facts: 4, inserted: 4, truncated: 0 });
    const capped = await seeded();
    expect(await detect(capped, { limits: { ...paged, event_pages: 2 } })).toMatchObject({ facts: 2, inserted: 2, truncated: 1 });
    expect(await detect(capped, { now: NOW + MINUTE, limits: paged })).toMatchObject({ facts: 2, inserted: 2, truncated: 0 });
    expect(await rows(db.admin, capped.tenant)).toHaveLength(4);
  });

  it("en pågående sletting holder deteksjonen til den er ferdig (slettevernet tas først)", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:fence" });
    const erasure = await db.admin.connect();
    let finished = false;
    let pending: Promise<DetectionReport> | undefined;
    try {
      await erasure.query("BEGIN");
      await lockErasureFenceForErasure(erasure, org.tenant);
      pending = detect(org).finally(() => { finished = true; });
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(finished, "deteksjonen må vente på slettingen").toBe(false);
      await erasure.query("COMMIT");
    } finally {
      erasure.release();
    }
    expect(await pending).toMatchObject({ inserted: 1 });
  });

  it("en ugyldig hendelse telles og lagres aldri, og den stanser ikke de gyldige", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, payload: { question_ref: "kq:x", trigger: "capture_gap", impact: "medium", urgency: "soon", note: "ekstra felt" }, recordedAt: NOW - 2 * HOUR });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, payload: { trigger: "capture_gap" }, recordedAt: NOW - 2 * HOUR });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:valid" });
    const report = await detect(org);
    expect(report).toMatchObject({ invalid: 2, inserted: 1 });
    expect((await rows(db.admin, org.tenant)).map((r) => r["question_ref"])).toEqual(["kq:valid"]);
  });
});

describe("WP-JX7a: porten mot Expert Router", () => {
  const seedOne = async (): Promise<Org> => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:router" });
    return org;
  };

  it("standardporten er no-op: hullet forblir åpent og markeres aldri som sendt", async () => {
    const org = await seedOne();
    const report = await detect(org);
    expect(report).toMatchObject({ inserted: 1, routed: 0 });
    expect(await listAll(org)).toMatchObject([{ status: "open", ex_ref: null }]);
  });

  it("en ruter som godtar merker routed med referansen, og får kun lukkede felt og mal-tekst", async () => {
    const org = await seedOne();
    const seen: ExpertRouteRequest[] = [];
    const router: ExpertRouterPort = { route: async (request) => { seen.push(request); return { accepted: true, ex_ref: "expert:synthetic-1" }; } };
    const report = await detect(org, { router });
    expect(report).toMatchObject({ inserted: 1, routed: 1 });
    expect(await listAll(org)).toMatchObject([{ status: "routed", ex_ref: "expert:synthetic-1" }]);
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual(["gap_id", "impact", "memory_space_id", "person_id", "question", "question_ref", "scope", "sensitivity", "tenant_id", "trigger", "urgency"]);
  });

  it("et svar uten gyldig referanse eller en feil i ruteren markerer ingenting", async () => {
    const org = await seedOne();
    const bad: ExpertRouterPort = { route: async () => ({ accepted: true, ex_ref: "ikke en ref" }) };
    expect(await detect(org, { router: bad })).toMatchObject({ inserted: 1, routed: 0 });
    expect(await listAll(org)).toMatchObject([{ status: "open", ex_ref: null }]);

    const other = await seedOne();
    const lines: string[] = [];
    const throwing: ExpertRouterPort = { route: async () => { throw new Error("router nede"); } };
    expect(await detect(other, { router: throwing, log: (line) => lines.push(line) })).toMatchObject({ inserted: 1, routed: 0, router_errors: 1 });
    expect(await listAll(other)).toMatchObject([{ status: "open", ex_ref: null }]);
    expect(lines.join("\n")).toContain("knowledge_gap_route_failed");
  });

  it("markGapRouted virker kun på et åpent hull med gyldig referanse", async () => {
    const org = await seedOne();
    await detect(org);
    const [gap] = await listAll(org);
    expect(await markGapRouted(db.app, org.tenant, gap!.gap_id, "ikke gyldig", { now_ms: NOW })).toBe(false);
    expect(await markGapRouted(db.app, org.tenant, gap!.gap_id, "expert:1", { now_ms: NOW + MINUTE })).toBe(true);
    expect(await markGapRouted(db.app, org.tenant, gap!.gap_id, "expert:2", { now_ms: NOW + MINUTE })).toBe(false);
  });
});

describe("WP-JX7a: avvisning, utløp og sveip", () => {
  const seedOne = async (questionRef = "kq:dismiss"): Promise<{ org: Org; gap: string }> => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef });
    await detect(org);
    const [gap] = await listAll(org);
    return { org, gap: gap!.gap_id };
  };

  it("eieren avviser: status, karenstid og revisjon; andre gang og ukjent id svarer riktig", async () => {
    const { org, gap } = await seedOne();
    const actor = { person_id: org.person, session_id: "session-owner" };
    expect(await dismissGap(db.app, org.tenant, gap, actor, { now_ms: NOW + HOUR })).toEqual({ dismissed: true });
    const [row] = await listAll(org);
    expect(row).toMatchObject({ status: "dismissed", expires_at: new Date(NOW + HOUR + 30 * DAY).toISOString(), updated_at: new Date(NOW + HOUR).toISOString() });
    expect(await dismissGap(db.app, org.tenant, gap, actor, { now_ms: NOW + HOUR })).toEqual({ dismissed: false, reason: "already_closed" });
    expect(await dismissGap(db.app, org.tenant, `gap_${"0".repeat(32)}`, actor, { now_ms: NOW })).toEqual({ dismissed: false, reason: "not_found" });
    const audit = await db.admin.query("SELECT person_id, session_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'knowledge_gap.dismissed'", [org.tenant]);
    expect(audit.rows).toEqual([{ person_id: org.person, session_id: "session-owner", payload: { gap_id: gap } }]);
  });

  it("et avvist hull gjenoppstår ikke i karenstiden, men en ny hendelse etter den gir et nytt", async () => {
    const { org, gap } = await seedOne("kq:suppress");
    await dismissGap(db.app, org.tenant, gap, { person_id: org.person, session_id: "s" }, { now_ms: NOW + HOUR });
    // Samme hendelse og et nytt signal med samme spørsmål i karenstiden: ingen ny rad.
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:suppress", recordedAt: NOW + DAY });
    expect((await detect(org, { now: NOW + 2 * DAY })).inserted).toBe(0);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:suppress", recordedAt: NOW + 32 * DAY });
    expect((await detect(org, { now: NOW + 33 * DAY })).inserted).toBe(1);
    expect((await rows(db.admin, org.tenant)).map((r) => r["status"]).sort()).toEqual(["dismissed", "open"]);
  });

  it("utløpte hull utløper i sveipet og slettes først etter karenstiden", async () => {
    const { org } = await seedOne("kq:expiry");
    const sweep = (now: number) => sweepKnowledgeGaps({ pool: db.app, tenantId: org.tenant, now: () => now });
    expect(await sweep(NOW + 29 * DAY)).toEqual({ expired: 0, purged: 0 });
    expect(await sweep(NOW + 30 * DAY)).toEqual({ expired: 1, purged: 0 });
    expect(await listAll(org)).toMatchObject([{ status: "expired" }]);
    expect(await sweep(NOW + 59 * DAY)).toEqual({ expired: 0, purged: 0 });
    expect(await sweep(NOW + 61 * DAY)).toEqual({ expired: 0, purged: 1 });
    expect(await listAll(org)).toEqual([]);
    const audit = await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'knowledge_gap.swept'", [org.tenant]);
    expect(audit.rows).toHaveLength(2);
  });

  it("et sendt hull utløper som et åpent og beholder referansen; avviste rader slettes etter karenstiden, ikke før", async () => {
    const routed = await seedOne("kq:routed-expiry");
    expect(await markGapRouted(db.app, routed.org.tenant, routed.gap, "expert:routed", { now_ms: NOW })).toBe(true);
    expect(await sweepKnowledgeGaps({ pool: db.app, tenantId: routed.org.tenant, now: () => NOW + 30 * DAY })).toEqual({ expired: 1, purged: 0 });
    expect(await listAll(routed.org)).toMatchObject([{ status: "expired", ex_ref: "expert:routed" }]);

    const dismissed = await seedOne("kq:dismissed-purge");
    await dismissGap(db.app, dismissed.org.tenant, dismissed.gap, { person_id: dismissed.org.person, session_id: "s" }, { now_ms: NOW });
    const sweep = (now: number) => sweepKnowledgeGaps({ pool: db.app, tenantId: dismissed.org.tenant, now: () => now });
    expect(await sweep(NOW + 59 * DAY)).toEqual({ expired: 0, purged: 0 });
    expect(await sweep(NOW + 61 * DAY)).toEqual({ expired: 0, purged: 1 });
    expect(await listAll(dismissed.org)).toEqual([]);
  });

  it("feillogger er redigert: hemmeligheter fra databasen eller ruteren når aldri loggen, og en dårlig rad stanser ikke de andre", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:ok" });
    for (let i = 0; i < 3; i += 1) await insertTask(db.admin, { tenant: org.tenant, person: org.person });
    // Satt sammen ved kjøring: en hemmelighetslignende fixture skal aldri stå i klartekst i repoet.
    const secret = "ghp_" + "Q".repeat(36);
    await db.admin.query(`CREATE FUNCTION jx7a_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom %', '${secret}'; END $$`);
    await db.admin.query(`CREATE TRIGGER jx7a_boom BEFORE INSERT ON knowledge_gap_requests FOR EACH ROW WHEN (NEW.tenant_id = '${org.tenant}' AND NEW.source_kind = 'repeated_task_failure') EXECUTE FUNCTION jx7a_boom()`);
    const lines: string[] = [];
    try {
      const router: ExpertRouterPort = { route: async () => { throw new Error(`router nede ${secret}`); } };
      expect(await detect(org, { router, log: (line) => lines.push(line) })).toMatchObject({ inserted: 1, failed: 1, router_errors: 1 });
    } finally {
      await db.admin.query("DROP TRIGGER jx7a_boom ON knowledge_gap_requests");
      await db.admin.query("DROP FUNCTION jx7a_boom()");
    }
    const logged = lines.join("\n");
    expect(logged).toContain("knowledge_gap_insert_failed");
    expect(logged).toContain("knowledge_gap_route_failed");
    expect(logged).not.toContain(secret);
    expect((await rows(db.admin, org.tenant)).map((r) => r["source_kind"])).toEqual(["knowledge_needed_event"]);
    const audit = await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'knowledge_gap.detected'", [org.tenant]);
    expect(audit.rows).toMatchObject([{ payload: { inserted: 1, failed: 1 } }]);
  });

  it("sveipet rører ikke andre tenanter", async () => {
    const { org } = await seedOne("kq:sweep-a");
    const { org: other } = await seedOne("kq:sweep-b");
    await sweepKnowledgeGaps({ pool: db.app, tenantId: org.tenant, now: () => NOW + 90 * DAY });
    expect(await listAll(other)).toMatchObject([{ status: "open" }]);
  });

  it("listefilteret er lukket", () => {
    expect(parseGapListFilter({})).toEqual({ ok: true, filter: { limit: 50 } });
    expect(parseGapListFilter({ status: "dismissed", limit: 5 })).toEqual({ ok: true, filter: { status: "dismissed", limit: 5 } });
    expect(parseGapListFilter({ status: "alle" })).toEqual({ ok: false, field: "status" });
    expect(parseGapListFilter({ limit: 0 })).toEqual({ ok: false, field: "limit" });
    expect(parseGapListFilter({ limit: 201 })).toEqual({ ok: false, field: "limit" });
    expect(parseGapListFilter({ limit: "5" })).toEqual({ ok: false, field: "limit" });
  });
});

describe("WP-JX7a: kunnskapskilder gjennom livsløpet", () => {
  const INSTANCE = "/synthetic/lifecycle";
  const statuses = async (org: Org): Promise<unknown[]> => (await rows(db.admin, org.tenant)).map((r) => r["status"]).sort();
  const sweep = (org: Org, now: number, extra: { source_limit?: number } = {}) => sweepKnowledgeGaps({ pool: db.app, tenantId: org.tenant, now: () => now, ...extra });

  it("en ugyldiggjøring må ha stått i et døgn før den blir et hull", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: INSTANCE, kind: "listing_cursor", invalidatedAt: NOW - 23 * HOUR });
    expect(await detect(org)).toMatchObject({ inserted: 0 });
    expect(await detect(org, { now: NOW + 2 * HOUR })).toMatchObject({ inserted: 1 });
  });

  it("et kildehull lukkes når kilden synker igjen, og en ny feil gir et nytt hull", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: INSTANCE, kind: "listing_cursor", invalidatedAt: NOW - 30 * HOUR });
    expect(await detect(org)).toMatchObject({ inserted: 1, recovered: 0 });
    await markSynced(db.admin, org.tenant, INSTANCE, NOW + HOUR);
    expect(await detect(org, { now: NOW + 2 * HOUR })).toMatchObject({ inserted: 0, recovered: 1 });
    expect(await statuses(org)).toEqual(["expired"]);
    const audit = await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'knowledge_gap.recovered'", [org.tenant]);
    expect(audit.rows).toEqual([{ payload: { recovered: 1 } }]);
    await markInvalid(db.admin, org.tenant, INSTANCE, NOW + 3 * HOUR);
    expect(await detect(org, { now: NOW + 30 * HOUR })).toMatchObject({ inserted: 1 });
    expect(await statuses(org)).toEqual(["expired", "open"]);
  });

  it("et foreldet kildehull lukkes av en vellykket synk, også når det allerede er sendt videre; andre hull står", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: INSTANCE, watermarkAt: NOW - 20 * DAY });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:other" });
    expect(await detect(org)).toMatchObject({ inserted: 2 });
    const [gap] = (await listAll(org)).filter((g) => g.source_kind === "knowledge_source_stale");
    expect(await markGapRouted(db.app, org.tenant, gap!.gap_id, "expert:stale", { now_ms: NOW })).toBe(true);
    await markSynced(db.admin, org.tenant, INSTANCE, NOW + HOUR);
    expect(await detect(org, { now: NOW + 2 * HOUR })).toMatchObject({ recovered: 1 });
    expect((await rows(db.admin, org.tenant)).map((r) => [r["source_kind"], r["status"]])).toEqual([["knowledge_needed_event", "open"], ["knowledge_source_stale", "expired"]]);
  });

  it("et dokument synket etter betingelsen motbeviser kildesignalet (tilstanden vedlikeholdes ikke); et eldre gjør det ikke", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: "/synthetic/off-invalid", kind: "listing_cursor", invalidatedAt: NOW - 30 * HOUR });
    await insertSyncedDocument(db.admin, { tenant: org.tenant, instance: "/synthetic/off-invalid", syncedAt: NOW - 29 * HOUR });
    await insertSyncState(db.admin, { tenant: org.tenant, instance: "/synthetic/off-stale", watermarkAt: NOW - 20 * DAY });
    await insertSyncedDocument(db.admin, { tenant: org.tenant, instance: "/synthetic/off-stale", syncedAt: NOW - DAY });
    expect(await detect(org)).toMatchObject({ facts: 0, inserted: 0 });
    await insertSyncState(db.admin, { tenant: org.tenant, instance: "/synthetic/broken", kind: "listing_cursor", invalidatedAt: NOW - 30 * HOUR });
    await insertSyncedDocument(db.admin, { tenant: org.tenant, instance: "/synthetic/broken", syncedAt: NOW - 31 * HOUR });
    expect(await detect(org, { now: NOW + MINUTE })).toMatchObject({ inserted: 1 });
  });

  it("en kilde som aldri er listet ferdig meldes ikke foreldet (markør eller sjekkpunkt er ikke nok)", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: "/synthetic/first-run", kind: "listing_cursor", watermarkAt: NOW - 20 * DAY });
    await insertSyncState(db.admin, { tenant: org.tenant, instance: "/synthetic/checkpoint", kind: "ingest_checkpoint", watermarkAt: NOW - 20 * DAY });
    expect(await detect(org)).toMatchObject({ facts: 0, inserted: 0 });
  });

  it("et avkortet tilstandssett lukker ingenting (ukjent er ikke friskt)", async () => {
    const org = await freshOrg(db.admin);
    for (const instance of ["/synthetic/a", "/synthetic/b"]) await insertSyncState(db.admin, { tenant: org.tenant, instance, watermarkAt: NOW - 20 * DAY });
    expect(await detect(org)).toMatchObject({ inserted: 2 });
    await markSynced(db.admin, org.tenant, "/synthetic/b", NOW);
    const capped = await detect(org, { now: NOW + MINUTE, limits: { events: 10, tool_failures: 10, task_failures: 10, sources: 1 } });
    expect(capped).toMatchObject({ recovered: 0, truncated: 1 });
    expect(await statuses(org)).toEqual(["open", "open"]);
    expect(await detect(org, { now: NOW + 2 * MINUTE })).toMatchObject({ recovered: 1 });
  });

  it("et avvist kildehull slettes ikke så lenge kilden har samme signal, og gjenoppstår aldri; frisk kilde gir sletting", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: INSTANCE, kind: "listing_cursor", invalidatedAt: NOW - 30 * HOUR });
    await detect(org);
    const [gap] = await listAll(org);
    await dismissGap(db.app, org.tenant, gap!.gap_id, { person_id: org.person, session_id: "s" }, { now_ms: NOW });
    expect(await sweep(org, NOW + 61 * DAY)).toEqual({ expired: 0, purged: 0 });
    expect(await detect(org, { now: NOW + 62 * DAY })).toMatchObject({ inserted: 0, duplicates: 1 });
    await markSynced(db.admin, org.tenant, INSTANCE, NOW + 62 * DAY);
    expect(await sweep(org, NOW + 63 * DAY, { source_limit: 0 }), "avkortet: ukjent, aldri slettet").toEqual({ expired: 0, purged: 0 });
    expect(await sweep(org, NOW + 63 * DAY)).toEqual({ expired: 0, purged: 1 });
    expect(await listAll(org)).toEqual([]);
  });

  it("et avvist kildehull står urørt når kilden blir frisk; en ny episode undertrykkes i avvisningsperioden og gir nytt hull etterpå", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: INSTANCE, watermarkAt: NOW - 20 * DAY });
    expect(await detect(org)).toMatchObject({ inserted: 1 });
    const [gap] = await listAll(org);
    await dismissGap(db.app, org.tenant, gap!.gap_id, { person_id: org.person, session_id: "s" }, { now_ms: NOW });
    await insertSyncedDocument(db.admin, { tenant: org.tenant, instance: INSTANCE, syncedAt: NOW + HOUR });
    // Gjenopprettingen lukker kun åpne og sendte hull: en avvist rad endres aldri (databasen forbyr det), så runden går igjennom.
    expect(await detect(org, { now: NOW + 2 * HOUR })).toMatchObject({ recovered: 0, inserted: 0 });
    expect(await statuses(org)).toEqual(["dismissed"]);
    // 16 dager senere er kilden foreldet igjen: undertrykt så lenge avvisningen gjelder (30 dager), deretter et nytt hull.
    expect(await detect(org, { now: NOW + 16 * DAY })).toMatchObject({ inserted: 0, duplicates: 1 });
    expect(await detect(org, { now: NOW + 31 * DAY })).toMatchObject({ inserted: 1 });
    expect(await statuses(org)).toEqual(["dismissed", "open"]);
  });

  it("et utløpt foreldet hull blir liggende mens kilden er foreldet, og slettes når den er frisk", async () => {
    const org = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: org.tenant, instance: INSTANCE, watermarkAt: NOW - 20 * DAY });
    await detect(org);
    expect(await sweep(org, NOW + 30 * DAY)).toEqual({ expired: 1, purged: 0 });
    expect(await sweep(org, NOW + 61 * DAY)).toEqual({ expired: 0, purged: 0 });
    expect(await detect(org, { now: NOW + 62 * DAY })).toMatchObject({ inserted: 0 });
    await markSynced(db.admin, org.tenant, INSTANCE, NOW + 62 * DAY);
    expect(await sweep(org, NOW + 63 * DAY)).toEqual({ expired: 0, purged: 1 });
  });
});

describe("WP-JX7a: sletting forplanter seg til kommende runder", () => {
  it("en fullført personsletting gjør at eldre signaler aldri blir hull, nye gjør det", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:before", recordedAt: NOW - 3 * HOUR });
    for (let i = 0; i < 3; i += 1) await insertTask(db.admin, { tenant: org.tenant, person: org.person, finishedAt: NOW - 2 * HOUR });
    await completedErasure(db.admin, org.tenant, { type: "person", person: org.person }, NOW - HOUR);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:after", recordedAt: NOW - MINUTE });
    const report = await detect(org);
    expect(report).toMatchObject({ inserted: 1, erased: 4 });
    expect((await rows(db.admin, org.tenant)).map((r) => r["question_ref"])).toEqual(["kq:after"]);
  });

  it("en fullført samtalesletting: samtalens signaler blir aldri hull igjen, andre samtaler gjør det", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:gone", sessionId: "ses-gone", recordedAt: NOW - 3 * HOUR });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:kept", sessionId: "ses-kept", recordedAt: NOW - 3 * HOUR });
    const taskId = await insertTask(db.admin, { tenant: org.tenant, person: org.person, spaces: ["home"], status: "completed" });
    for (let i = 0; i < 3; i += 1) await insertToolExecution(db.admin, { tenant: org.tenant, person: org.person, taskId, sessionId: "ses-gone", executedAt: NOW - 3 * HOUR });
    await completedErasure(db.admin, org.tenant, { type: "conversation", session: "ses-gone" }, NOW - HOUR);
    expect(await detect(org)).toMatchObject({ erased: 4, inserted: 1 });
    expect((await rows(db.admin, org.tenant)).map((r) => r["question_ref"])).toEqual(["kq:kept"]);
  });

  it("flere fullførte slettinger: den SENEST fullførte gjelder, også når en lang sletting startet før en kort", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:between", recordedAt: NOW - 5 * HOUR });
    // Den lange startet tidligst og ble sist ferdig; den korte startet senere og ble ferdig før hendelsen.
    await completedErasure(db.admin, org.tenant, { type: "person", person: org.person }, NOW - 2 * HOUR, NOW - 10 * HOUR);
    await completedErasure(db.admin, org.tenant, { type: "person", person: org.person }, NOW - 330 * MINUTE, NOW - 6 * HOUR);
    expect(await detect(org)).toMatchObject({ erased: 1, inserted: 0 });
  });

  it("en fullført tenantsletting gjelder alle, og eierens sletting gjelder signaler uten egen person (kildene)", async () => {
    const tenantWide = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: tenantWide.tenant, person: tenantWide.person, questionRef: "kq:old", recordedAt: NOW - 3 * HOUR });
    await completedErasure(db.admin, tenantWide.tenant, { type: "tenant" }, NOW - HOUR);
    await insertKnowledgeNeeded(db.admin, { tenant: tenantWide.tenant, person: tenantWide.person, questionRef: "kq:new", recordedAt: NOW - MINUTE });
    expect(await detect(tenantWide)).toMatchObject({ erased: 1, inserted: 1 });
    const owned = await freshOrg(db.admin);
    await insertSyncState(db.admin, { tenant: owned.tenant, kind: "listing_cursor", invalidatedAt: NOW - 30 * HOUR });
    await completedErasure(db.admin, owned.tenant, { type: "person", person: owned.person }, NOW - 26 * HOUR);
    expect(await detect(owned)).toMatchObject({ erased: 1, inserted: 0 });
  });

  it("en fullført romsletting gjelder kun det rommet", async () => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, space: "home", questionRef: "kq:home", recordedAt: NOW - 3 * HOUR });
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:personal", recordedAt: NOW - 3 * HOUR });
    await completedErasure(db.admin, org.tenant, { type: "memory_space", space: "home" }, NOW - HOUR);
    const report = await detect(org);
    expect(report).toMatchObject({ inserted: 1, erased: 1 });
    expect((await rows(db.admin, org.tenant)).map((r) => r["question_ref"])).toEqual(["kq:personal"]);
  });
});

describe("WP-JX7a: isolasjon og databasens vern", () => {
  const seedOne = async (space = "personal"): Promise<{ org: Org; gap: string }> => {
    const org = await freshOrg(db.admin);
    await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, space, questionRef: "kq:iso" });
    await detect(org);
    const [gap] = await listAll(org);
    return { org, gap: gap!.gap_id };
  };

  it("tenant B ser, endrer og sletter aldri tenant A (RLS som runtime-rollen)", async () => {
    const a = await seedOne();
    const b = await seedOne();
    expect((await listAll(a.org)).map((g) => g.gap_id)).toEqual([a.gap]);
    expect((await listAll(b.org)).map((g) => g.gap_id)).toEqual([b.gap]);
    const actor = { person_id: b.org.person, session_id: "s" };
    expect(await dismissGap(db.app, b.org.tenant, a.gap, actor, { now_ms: NOW })).toEqual({ dismissed: false, reason: "not_found" });
    await asApp(b.org.tenant, GAP_SPACES.join(","), async (c) => {
      expect((await c.query("SELECT 1 FROM knowledge_gap_requests WHERE gap_id = $1", [a.gap])).rows).toEqual([]);
      expect((await c.query("UPDATE knowledge_gap_requests SET status = 'dismissed' WHERE gap_id = $1", [a.gap])).rowCount).toBe(0);
      expect((await c.query("DELETE FROM knowledge_gap_requests WHERE gap_id = $1", [a.gap])).rowCount).toBe(0);
    });
    expect((await listAll(a.org))[0]!.status).toBe("open");
  });

  it("WITH CHECK: en rad kan ikke skrives for en annen tenant eller i et rom utenfor konteksten", async () => {
    const a = await seedOne();
    const b = await freshOrg(db.admin);
    const insert = (c: pg.PoolClient, tenant: string, space: string) =>
      c.query(
        `INSERT INTO knowledge_gap_requests (tenant_id, gap_id, memory_space_id, person_id, source_kind, source_digest, subject_digest, dedupe_key, session_id, trigger_kind, impact, urgency, scope, sensitivity, signal_at, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, 'p', 'repeated_task_failure', $4, $4, $4, 's', 'task_failure', 'low', 'routine', 'private', 'PRIVATE', $5, $5, $5, $5)`,
        [tenant, `gap_${"a".repeat(32)}`, space, "b".repeat(64), new Date(NOW)]
      );
    await expect(asApp(b.tenant, "personal", (c) => insert(c, a.org.tenant, "personal"))).rejects.toThrow(/row-level security/);
    await expect(asApp(b.tenant, "personal", (c) => insert(c, b.tenant, "home"))).rejects.toThrow(/row-level security/);
    await expect(asApp(b.tenant, "personal,health", (c) => insert(c, b.tenant, "health"))).rejects.toThrow(/knowledge_gap_requests_space_ck|row-level security/);
    await expect(asApp(b.tenant, "personal", (c) => insert(c, b.tenant, "personal"))).resolves.toBeDefined();
  });

  it("rom-policyen skjuler rader utenfor romkonteksten, og uten kontekst er standarden nekt", async () => {
    const a = await seedOne("home");
    await asApp(a.org.tenant, "personal", async (c) => expect((await c.query("SELECT 1 FROM knowledge_gap_requests")).rows).toEqual([]));
    await asApp(a.org.tenant, null, async (c) => expect((await c.query("SELECT 1 FROM knowledge_gap_requests")).rows).toEqual([]));
    await asApp(null, "home", async (c) => expect((await c.query("SELECT 1 FROM knowledge_gap_requests")).rows).toEqual([]));
    await asApp(a.org.tenant, "home", async (c) => expect((await c.query("SELECT 1 FROM knowledge_gap_requests")).rows).toHaveLength(1));
  });

  it("databasen nekter å endre innhold, å hoppe i tilstanden og å slette et aktivt hull", async () => {
    const a = await seedOne();
    const q = (sql: string) => db.admin.query(sql, [a.org.tenant, a.gap]);
    await expect(q("UPDATE knowledge_gap_requests SET question = 'endret' WHERE tenant_id = $1 AND gap_id = $2")).rejects.toThrow(/knowledge_gap_content_immutable/);
    await expect(q("UPDATE knowledge_gap_requests SET ex_ref = 'x:1' WHERE tenant_id = $1 AND gap_id = $2")).rejects.toThrow(/knowledge_gap_ex_ref_only_when_routed/);
    await expect(q("UPDATE knowledge_gap_requests SET status = 'routed' WHERE tenant_id = $1 AND gap_id = $2")).rejects.toThrow(/knowledge_gap_requests_routed_ck/);
    await expect(q("UPDATE knowledge_gap_requests SET expires_at = expires_at + interval '1 day' WHERE tenant_id = $1 AND gap_id = $2")).rejects.toThrow(/knowledge_gap_expiry_only_on_dismiss/);
    await expect(q("DELETE FROM knowledge_gap_requests WHERE tenant_id = $1 AND gap_id = $2")).rejects.toThrow(/knowledge_gap_delete_forbidden/);
    await expect(asApp(a.org.tenant, "personal", (c) => c.query("UPDATE knowledge_gap_requests SET question = 'x' WHERE gap_id = $1", [a.gap]))).rejects.toThrow(/permission denied/);
    await q("UPDATE knowledge_gap_requests SET status = 'dismissed' WHERE tenant_id = $1 AND gap_id = $2");
    await expect(q("UPDATE knowledge_gap_requests SET status = 'open' WHERE tenant_id = $1 AND gap_id = $2")).rejects.toThrow(/knowledge_gap_transition_forbidden/);
    await expect(q("DELETE FROM knowledge_gap_requests WHERE tenant_id = $1 AND gap_id = $2")).resolves.toBeDefined();
  });

  it("en ny rad må være åpen og uten rutereferanse, og to aktive hull med samme nøkkel avvises", async () => {
    const a = await seedOne();
    const clone = (status: string, gapId: string, digest: string) =>
      db.admin.query(
        `INSERT INTO knowledge_gap_requests (tenant_id, gap_id, memory_space_id, person_id, source_kind, source_digest, subject_digest, dedupe_key, session_id, question_ref, trigger_kind, impact, urgency, scope, sensitivity, status, signal_at, created_at, updated_at, expires_at)
         SELECT tenant_id, $3, memory_space_id, person_id, source_kind, $4, subject_digest, dedupe_key, session_id, question_ref, trigger_kind, impact, urgency, scope, sensitivity, $5, signal_at, created_at, updated_at, expires_at
           FROM knowledge_gap_requests WHERE tenant_id = $1 AND gap_id = $2`,
        [a.org.tenant, a.gap, gapId, digest, status]
      );
    await expect(clone("dismissed", `gap_${"1".repeat(32)}`, "1".repeat(64))).rejects.toThrow(/knowledge_gap_new_row_must_be_open/);
    await expect(clone("open", `gap_${"2".repeat(32)}`, "2".repeat(64))).rejects.toThrow(/knowledge_gap_requests_active_dedupe/);
  });

  it("lageret nekter en kandidat med noe som ligner en hemmelighet, også om detektoren skulle sluppet den igjennom (siste linje)", async () => {
    const org = await freshOrg(db.admin);
    const eventId = await insertKnowledgeNeeded(db.admin, { tenant: org.tenant, person: org.person, questionRef: "kq:scan" });
    const [candidate] = detectGaps(
      [{ kind: "knowledge_needed", signal_id: eventId, space: "personal", person_id: org.person, task_id: "task-scan", session_id: null, at_ms: NOW, trust_level: "trusted", question_ref: "kq:scan", trigger: "capture_gap", impact: "low", urgency: "routine" }],
      { now_ms: NOW, run_session_id: "kgsweep_scan", default_person_id: org.person, spaceSensitivity: () => "PRIVATE" }
    ).candidates;
    const leaked = "ghp_" + "Z".repeat(36);
    await expect(withGapTransaction(db.app, org.tenant, (c) => insertGap(c, org.tenant, { ...candidate!, question: `Syntetisk ${leaked}` }, { now_ms: NOW }))).rejects.toThrow(/knowledge_gap_secret_rejected/);
    expect(await rows(db.admin, org.tenant)).toEqual([]);
  });

  it("runtime-rollen har ingen andre rettigheter enn det den trenger", async () => {
    const { rows: grants } = await db.admin.query<{ privilege_type: string }>(
      "SELECT DISTINCT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'jarvis_app' AND table_name = 'knowledge_gap_requests' ORDER BY 1"
    );
    expect(grants.map((g) => g.privilege_type)).toEqual(["DELETE", "INSERT", "SELECT"]);
    const { rows: columns } = await db.admin.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'jarvis_app' AND table_name = 'knowledge_gap_requests' AND privilege_type = 'UPDATE' ORDER BY 1"
    );
    expect(columns.map((c) => c.column_name)).toEqual(["ex_ref", "expires_at", "status", "updated_at"]);
  });
});
