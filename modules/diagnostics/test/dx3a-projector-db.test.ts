import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import { createPool, lockErasureFenceForErasure, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { IncidentService, type IncidentFact } from "@jarvis/incidents";
import { runDiagnosticProjection, type DiagnosticProjectionResult } from "../src/projector.ts";

/**
 * WP-DX3a: prosjektoren mot EKTE Postgres som den begrensede app-rollen (FORCE RLS). Hendelsene åpnes og løses gjennom den samme tjenesten produsentene bruker
 * (`openFromFact`/`resolveByCheck`); kilderadene (utrullinger, eksekusjoner, oppgaver) er syntetiske.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let incidents: IncidentService;
const A = "tenant-dx3a-a";
const B = "tenant-dx3a-b";
const OWNER = "person-dx3a-owner";

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx3a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_dx3a LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_dx3a");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','A','business'), ('${B}','B','business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${A}'), ('${OWNER}','${B}');
  `);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_dx3a", password: "pw2" });
  incidents = new IncidentService(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const project = (tenantId: string = A, spaceId: MemorySpace = "business", limit = 100): Promise<DiagnosticProjectionResult> =>
  runDiagnosticProjection({ pool: app, log: () => undefined }, { tenantId, spaceId, limit });

const now = () => new Date().toISOString();

function fact(source_kind: IncidentFact["source_kind"], subject: string, evidence: Partial<IncidentFact["evidence"]> = {}): IncidentFact {
  const types = { scheduler: "scheduler_job", watchdog: "health_check", slo: "slo_breach", provider: "health_check", deployment: "deployment", sentry: "application_error", infra_execution: "infra_execution" } as const;
  return { source_kind, subject, title: `Hendelse for ${subject}`, severity: "normal", observed_at: now(), evidence: { source_type: types[source_kind], source_ref: subject, summary: `observert for ${subject}`, ...evidence } };
}

async function open(tenant: string, f: IncidentFact, space: MemorySpace = "business"): Promise<string> {
  const result = await incidents.openFromFact(tenant, space, f);
  if (result.action === "suppressed") throw new Error(`suppressed: ${result.reason}`);
  return result.incident.incident_id;
}

async function resolve(tenant: string, incidentId: string, space: MemorySpace = "business"): Promise<void> {
  await incidents.resolveByCheck(tenant, space, incidentId, {
    source_type: "health_check", summary: "målt på nytt", observed_at: now(), verified_by: "source_recheck", basis: "syntetisk kontroll", reason: "betingelsen er borte"
  });
}

async function execution(tenant: string, tool: string, action: string, outcome: string, provider = "coolify"): Promise<string> {
  const id = `exec-${randomUUID()}`;
  await admin.query(
    `INSERT INTO infra_executions (execution_id, tenant_id, target, provider, tool_id, action, risk_class, idempotency_key, requested_operation, recovery_plan, verification_outcome)
     VALUES ($1, $2, 'app', $3, $4, $5, 'B', $6, 'syntetisk', 'none', $7)`,
    [id, tenant, provider, tool, action, id, outcome]
  );
  return id;
}

async function deploymentRow(tenant: string, repo: string, ref: string, deployedAt: string, status = "failure"): Promise<string> {
  const id = `dep-${randomUUID()}`;
  await admin.query(
    `INSERT INTO deployments (deployment_id, tenant_id, source, repo, commit_sha, ref, status, deployed_at) VALUES ($1, $2, 'manual', $3, 'abcdef0123456789abcdef0123456789abcdef01', $4, $5, $6)`,
    [id, tenant, repo, ref, status, deployedAt]
  );
  return id;
}

interface MatchRow { incident_id: string; outcome: string; fingerprint_id: string | null }
const matches = async (tenant: string): Promise<MatchRow[]> =>
  (await admin.query("SELECT incident_id, outcome, fingerprint_id FROM incident_fingerprint_matches WHERE tenant_id = $1 ORDER BY matched_at, incident_id", [tenant])).rows as MatchRow[];
const matchOf = async (incidentId: string): Promise<MatchRow | undefined> =>
  (await admin.query("SELECT incident_id, outcome, fingerprint_id FROM incident_fingerprint_matches WHERE incident_id = $1", [incidentId])).rows[0] as MatchRow | undefined;
const fingerprint = async (id: string) =>
  (await admin.query("SELECT * FROM fault_fingerprints WHERE fingerprint_id = $1", [id])).rows[0] as { occurrence_count: number; subject_ref: string; failure_class: string; component_id: string; dependency: string | null; source_kind: string; signature_hash: string; features: Record<string, string> };
interface EdgeRow { from_incident_id: string; kind: string; to_kind: string; to_ref: string; to_incident_id: string | null; basis: string; truth: string }
const edgesOf = async (incidentId: string): Promise<EdgeRow[]> =>
  (await admin.query("SELECT from_incident_id, kind, to_kind, to_ref, to_incident_id, basis, truth FROM incident_edges WHERE from_incident_id = $1 ORDER BY kind, to_ref", [incidentId])).rows as EdgeRow[];
const counts = async () => (await admin.query("SELECT (SELECT count(*)::int FROM fault_fingerprints) AS f, (SELECT count(*)::int FROM incident_fingerprint_matches) AS m, (SELECT count(*)::int FROM incident_edges) AS e, (SELECT count(*)::int FROM audit_events WHERE type LIKE 'diagnostic.%') AS a")).rows[0] as { f: number; m: number; e: number; a: number };
const auditFor = async (incidentId: string) =>
  (await admin.query("SELECT type, payload, person_id, actor_kind, trace_id FROM audit_events WHERE type LIKE 'diagnostic.%' AND payload->>'incident_id' = $1", [incidentId])).rows as Array<{ type: string; payload: Record<string, unknown>; person_id: string; actor_kind: string; trace_id: string | null }>;

describe("A: avtrykk, treff og revisjon - og idempotens", () => {
  it("en hendelse får avtrykk, treff og revisjonsrad; to kjøringer etter hverandre gir ingen nye rader", async () => {
    const id = await open(A, fact("watchdog", "database"));
    const first = await project();
    expect(first).toMatchObject({ examined: 1, matched: 1, insufficient: 0, failed: 0 });
    const match = await matchOf(id);
    expect(match).toMatchObject({ outcome: "matched" });
    const fp = await fingerprint(match!.fingerprint_id!);
    expect(fp).toMatchObject({ source_kind: "watchdog", subject_ref: "database", failure_class: "health_check", component_id: "core.watchdog", occurrence_count: 1, dependency: null });
    const audit = await auditFor(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ type: "diagnostic.fingerprint_matched", person_id: "system", actor_kind: "system", payload: { incident_id: id, fingerprint_id: match!.fingerprint_id, signature_version: 1 } });
    expect(audit[0]!.trace_id).toMatch(/^corr-[0-9a-f]{16}$/);

    const before = await counts();
    const second = await project();
    expect(second).toEqual({ examined: 0, matched: 0, insufficient: 0, edges: 0, failed: 0 });
    expect(await counts()).toEqual(before);
    expect((await fingerprint(match!.fingerprint_id!)).occurrence_count).toBe(1);
  });

  it("for få trekk (manuell hendelse) gir treffrad UTEN avtrykk, og sier det i revisjonssporet", async () => {
    const manual = await incidents.createIncident(A, "business", { title: "Manuell hendelse", owner_person_id: OWNER });
    const r = await project();
    expect(r).toMatchObject({ examined: 1, matched: 0, insufficient: 1 });
    expect(await matchOf(manual.incident_id)).toEqual({ incident_id: manual.incident_id, outcome: "insufficient_features", fingerprint_id: null });
    expect((await auditFor(manual.incident_id)).map((a) => a.type)).toEqual(["diagnostic.fingerprint_insufficient"]);
    // En vurdert hendelse uten avtrykk vurderes ikke på nytt.
    expect(await project()).toEqual({ examined: 0, matched: 0, insufficient: 0, edges: 0, failed: 0 });
  });

  it("tittel og bevis-sammendrag leses aldri inn i diagnosetabellene eller revisjonssporet", async () => {
    const marker = "zzhemmelignavnzz";
    const f = fact("scheduler", "job-marker", { summary: `${marker} i sammendraget` });
    const id = await open(A, { ...f, title: `${marker} i tittelen` });
    await project();
    for (const table of ["fault_fingerprints", "incident_fingerprint_matches", "incident_edges"]) {
      const n = (await admin.query(`SELECT count(*)::int AS n FROM ${table} t WHERE to_jsonb(t.*)::text LIKE '%${marker}%'`)).rows[0] as { n: number };
      expect(n.n, table).toBe(0);
    }
    const n = (await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type LIKE 'diagnostic.%' AND payload::text LIKE '%' || $1 || '%'", [marker])).rows[0] as { n: number };
    expect(n.n).toBe(0);
    expect(await matchOf(id)).toBeDefined();
  });
});

describe("B: samme feil igjen - samme avtrykk, teller og recurred_as", () => {
  it("ny kjøring (ny id) av samme handling og utfall: samme avtrykk, teller 2, og recurred_as fra den LØSTE forrige", async () => {
    const e1 = await execution(A, "infra.coolify", "deploy_service", "FAILED");
    const first = await open(A, fact("infra_execution", e1));
    await project();
    await resolve(A, first);
    const e2 = await execution(A, "infra.coolify", "deploy_service", "FAILED");
    const second = await open(A, fact("infra_execution", e2));
    const r = await project();
    expect(r).toMatchObject({ examined: 1, matched: 1 });
    const m1 = await matchOf(first);
    const m2 = await matchOf(second);
    expect(m2!.fingerprint_id).toBe(m1!.fingerprint_id);
    expect((await fingerprint(m2!.fingerprint_id!)).occurrence_count).toBe(2);
    expect(await edgesOf(first)).toEqual(expect.arrayContaining([
      { from_incident_id: first, kind: "recurred_as", to_kind: "incident", to_ref: second, to_incident_id: second, basis: "same_fingerprint", truth: "PROVISIONAL" }
    ]));
    expect(await edgesOf(second)).toEqual([{ from_incident_id: second, kind: "depends_on", to_kind: "component", to_ref: "coolify", to_incident_id: null, basis: "same_dependency", truth: "PROVISIONAL" }]);
  });

  it("bare den NYESTE løste forrige hendelsen lenkes; en som ikke er løst, eller ble løst etter at den nye ble åpnet, lenkes ikke", async () => {
    const open1 = await open(A, fact("infra_execution", await execution(A, "infra.pg", "migrate", "PARTIAL", "postgres")));
    const open2 = await open(A, fact("infra_execution", await execution(A, "infra.pg", "migrate", "PARTIAL", "postgres")));
    await project();
    expect((await edgesOf(open1)).filter((e) => e.kind === "recurred_as")).toEqual([]);
    await resolve(A, open1);
    await resolve(A, open2);
    const third = await open(A, fact("infra_execution", await execution(A, "infra.pg", "migrate", "PARTIAL", "postgres")));
    const fourth = await open(A, fact("infra_execution", await execution(A, "infra.pg", "migrate", "PARTIAL", "postgres")));
    // `third` løses ETTER at `fourth` er åpnet: den er ikke en «forrige løst» for `fourth`.
    await resolve(A, third);
    await project();
    const recurred = async (id: string) => (await edgesOf(id)).filter((e) => e.kind === "recurred_as").map((e) => e.to_incident_id);
    expect(await recurred(open2)).toEqual(expect.arrayContaining([third]));
    expect(await recurred(open1)).toEqual([]);
    expect(await recurred(third)).toEqual([]);
    expect(await recurred(open2)).toContain(fourth);
  });
});

describe("C: kanter fra det Jarvis allerede har registrert", () => {
  it("deployed_after peker på den nyeste utrullingen FØR observasjonen, for riktig repo", async () => {
    const hour = 3_600_000;
    const older = await deploymentRow(A, "acme/api", "main", new Date(Date.now() - 3 * hour).toISOString(), "success");
    const suspect = await deploymentRow(A, "acme/api", "main", new Date(Date.now() - hour).toISOString());
    await deploymentRow(A, "acme/api", "main", new Date(Date.now() + hour).toISOString(), "success");
    await deploymentRow(A, "acme/other", "main", new Date(Date.now() - 1000).toISOString());
    const id = await open(A, fact("deployment", "acme/api@main", { source_ref: suspect }));
    await project();
    const edges = await edgesOf(id);
    expect(edges).toEqual([{ from_incident_id: id, kind: "deployed_after", to_kind: "deployment", to_ref: suspect, to_incident_id: null, basis: "time_window_correlation", truth: "PROVISIONAL" }]);
    expect(edges[0]!.to_ref).not.toBe(older);
    const m = await matchOf(id);
    expect((await fingerprint(m!.fingerprint_id!)).features).toEqual({ build_ref: "abcdef012345", deploy_source: "manual" });
  });

  it("provider: depends_on til tilkoblingen", async () => {
    const id = await open(A, fact("provider", "google_drive"));
    await project();
    expect(await edgesOf(id)).toEqual([{ from_incident_id: id, kind: "depends_on", to_kind: "component", to_ref: "google_drive", to_incident_id: null, basis: "same_dependency", truth: "PROVISIONAL" }]);
  });

  it("repaired_by og retry_of etterlenkes også når de kommer ETTER treffet (én gang, ikke to)", async () => {
    const id = await open(A, fact("scheduler", "job-repair"));
    await project();
    const taskId = `task-${randomUUID()}`;
    await admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1, $2, $3, 'reparasjon', 'created', '{}'::jsonb)", [taskId, A, OWNER]);
    await admin.query("INSERT INTO incident_repair_tasks (incident_id, task_id, tenant_id) VALUES ($1, $2, $3)", [id, taskId, A]);
    const original = await execution(A, "infra.coolify", "restart_service", "FAILED");
    await admin.query(
      `INSERT INTO infra_recovery_actions (recovery_id, tenant_id, tool_id, action, idempotency_key, incident_id, recovery_strategy, status, recovery_of_execution_id)
       VALUES ($1, $2, 'infra.coolify', 'restart_service', $1, $3, 'retry', 'FAILED', $4)`,
      [`rec-${randomUUID()}`, A, id, original]
    );
    const r = await project();
    expect(r).toMatchObject({ examined: 0, edges: 2 });
    expect(await edgesOf(id)).toEqual([
      { from_incident_id: id, kind: "repaired_by", to_kind: "repair_task", to_ref: taskId, to_incident_id: null, basis: "fk_reference", truth: "PROVISIONAL" },
      { from_incident_id: id, kind: "retry_of", to_kind: "infra_execution", to_ref: original, to_incident_id: null, basis: "fk_reference", truth: "PROVISIONAL" }
    ]);
    const before = await counts();
    expect((await project()).edges).toBe(0);
    expect(await counts()).toEqual(before);
    const linked = (await admin.query("SELECT payload FROM audit_events WHERE type = 'diagnostic.edges_linked' ORDER BY audit_id DESC LIMIT 1")).rows[0] as { payload: { incident_ids: string[]; edges: number } };
    expect(linked.payload).toEqual({ incident_ids: [id], edges: 2 });
  });

  it("ingenting promoteres: ingen bevis endres, ingen hendelse endres, og ingen kant er VERIFIED", async () => {
    const snapshot = async () => (await admin.query(
      "SELECT (SELECT md5(coalesce(string_agg(evidence_id || status || coalesce(verified_by,''), ',' ORDER BY evidence_id), '')) FROM incident_evidence) AS e, (SELECT md5(coalesce(string_agg(incident_id || status || updated_at::text, ',' ORDER BY incident_id), '')) FROM incidents) AS i"
    )).rows[0];
    await open(A, fact("sentry", "issue-4711", { status: "UNVERIFIED" }));
    const before = await snapshot();
    await project();
    expect(await snapshot()).toEqual(before);
    const verified = (await admin.query("SELECT count(*)::int AS n FROM incident_edges WHERE truth NOT IN ('UNVERIFIED','PROVISIONAL')")).rows[0] as { n: number };
    expect(verified.n).toBe(0);
  });
});

describe("D: tenant, minneområde, samtidighet og feil i én hendelse", () => {
  it("en kjøring for tenant A rører ikke tenant B sine hendelser, og omvendt", async () => {
    const bId = await open(B, fact("watchdog", "database"));
    await project(A);
    expect(await matchOf(bId)).toBeUndefined();
    const r = await project(B);
    expect(r).toMatchObject({ examined: 1, matched: 1 });
    const bMatch = await matchOf(bId);
    const aMatch = (await matches(A)).find((m) => m.fingerprint_id !== null)!;
    expect(bMatch!.fingerprint_id).not.toBe(aMatch.fingerprint_id);
    const row = (await admin.query("SELECT tenant_id FROM fault_fingerprints WHERE fingerprint_id = $1", [bMatch!.fingerprint_id])).rows[0] as { tenant_id: string };
    expect(row.tenant_id).toBe(B);
  });

  it("samme feil i to minneområder gir TO avtrykk; en business-kjøring ser ikke personal-hendelser", async () => {
    const personal = await open(A, fact("watchdog", "shared-check"), "personal");
    const business = await open(A, fact("watchdog", "shared-check"), "business");
    await project(A, "business");
    expect(await matchOf(personal)).toBeUndefined();
    await project(A, "personal");
    const p = await matchOf(personal);
    const b = await matchOf(business);
    expect(p!.fingerprint_id).not.toBe(b!.fingerprint_id);
    expect((await fingerprint(p!.fingerprint_id!)).signature_hash).toBe((await fingerprint(b!.fingerprint_id!)).signature_hash);
    expect((await fingerprint(p!.fingerprint_id!)).occurrence_count).toBe(1);
  });

  it("samtidige kjøringer gir ingen duplikater og teller nøyaktig", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) ids.push(await open(A, fact("infra_execution", await execution(A, "infra.portainer", "pull_image", "UNKNOWN", "portainer"))));
    const results = await Promise.all([project(), project(), project(), project()]);
    expect(results.reduce((a, r) => a + r.examined, 0)).toBe(6);
    expect(results.reduce((a, r) => a + r.failed, 0)).toBe(0);
    const found = await Promise.all(ids.map(matchOf));
    expect(new Set(found.map((m) => m!.fingerprint_id)).size).toBe(1);
    expect((await fingerprint(found[0]!.fingerprint_id!)).occurrence_count).toBe(6);
  });

  it("bunken er avgrenset, eldste først, og resten tas neste gang", async () => {
    const first = await open(A, fact("scheduler", "job-batch-1"));
    const second = await open(A, fact("scheduler", "job-batch-2"));
    const r = await project(A, "business", 1);
    expect(r.examined).toBe(1);
    expect(await matchOf(first)).toBeDefined();
    expect(await matchOf(second)).toBeUndefined();
    // En bunke under 1 heves til 1 (aldri «ingenting» og aldri en feil).
    expect((await project(A, "business", 0)).examined).toBe(1);
    expect(await matchOf(second)).toBeDefined();
  });

  /** Venter til en av app-rollens forbindelser står og venter på en lås (kjøringen er blokkert, ikke bare treg). */
  async function waitUntilBlocked(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      const n = (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'jarvis_dx3a' AND wait_event_type = 'Lock'")).rows[0] as { n: number };
      if (n.n > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("kjøringen ble aldri blokkert");
  }

  it("erasure-vernet tas først: mens en sletting holder den eksklusive låsen, venter kjøringen og skriver ingenting", async () => {
    const id = await open(A, fact("scheduler", "job-fence"));
    const holder = await admin.connect();
    let running: Promise<DiagnosticProjectionResult> | undefined;
    try {
      await holder.query("BEGIN");
      await lockErasureFenceForErasure(holder, A);
      let settled = false;
      running = project().then((r) => { settled = true; return r; });
      await waitUntilBlocked();
      expect(settled).toBe(false);
      expect(await matchOf(id)).toBeUndefined();
      await holder.query("COMMIT");
      expect((await running).matched).toBe(1);
      expect(await matchOf(id)).toBeDefined();
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      await running?.catch(() => undefined);
    }
  });

  it("en annen skriver rakk hendelsen først mens kjøringen pågikk: alt kjøringen skrev for den rulles tilbake (også avtrykket og telleren)", async () => {
    const id = await open(A, fact("scheduler", "job-race"));
    const rival = await admin.connect();
    let running: Promise<DiagnosticProjectionResult> | undefined;
    try {
      await rival.query("BEGIN");
      await rival.query(
        "INSERT INTO incident_fingerprint_matches (tenant_id, memory_space_id, incident_id, signature_version, outcome) VALUES ($1, 'business', $2, 1, 'insufficient_features')",
        [A, id]
      );
      running = project();
      await waitUntilBlocked();
      await rival.query("COMMIT");
      expect(await running).toEqual({ examined: 1, matched: 0, insufficient: 0, edges: 0, failed: 0 });
      expect((await admin.query("SELECT count(*)::int AS n FROM fault_fingerprints WHERE subject_ref = 'job-race'")).rows[0]).toEqual({ n: 0 });
      expect(await matchOf(id)).toEqual({ incident_id: id, outcome: "insufficient_features", fingerprint_id: null });
      expect(await auditFor(id)).toEqual([]);
    } finally {
      await rival.query("ROLLBACK").catch(() => undefined);
      rival.release();
      await running?.catch(() => undefined);
    }
  });

  it("én hendelse som feiler ved lagring ruller KUN sin egen del tilbake (også telleren), og de andre fullføres", async () => {
    const poisoned = await open(A, fact("scheduler", "job-poison"));
    const fine = await open(A, fact("scheduler", "job-fine"));
    await admin.query(
      `CREATE OR REPLACE FUNCTION dx3a_test_poison() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.incident_id = '${poisoned}' THEN RAISE EXCEPTION 'syntetisk_feil'; END IF; RETURN NEW; END $$;
       CREATE TRIGGER dx3a_test_poison BEFORE INSERT ON incident_fingerprint_matches FOR EACH ROW EXECUTE FUNCTION dx3a_test_poison();`
    );
    const lines: string[] = [];
    try {
      const r = await runDiagnosticProjection({ pool: app, log: (l) => lines.push(l) }, { tenantId: A, spaceId: "business", limit: 100 });
      expect(r).toMatchObject({ failed: 1, matched: 1 });
      expect(await matchOf(poisoned)).toBeUndefined();
      expect(await matchOf(fine)).toBeDefined();
      const orphan = (await admin.query("SELECT count(*)::int AS n FROM fault_fingerprints WHERE subject_ref = 'job-poison'")).rows[0] as { n: number };
      expect(orphan.n).toBe(0);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(poisoned);
      expect(lines[0]).not.toContain("syntetisk_feil");
    } finally {
      await admin.query("DROP TRIGGER dx3a_test_poison ON incident_fingerprint_matches; DROP FUNCTION dx3a_test_poison();");
    }
    expect((await project()).matched).toBe(1);
    expect(await matchOf(poisoned)).toBeDefined();
  });
});
