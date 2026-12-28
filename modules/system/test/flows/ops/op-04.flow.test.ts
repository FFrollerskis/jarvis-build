import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, until, type ApiHandle, type TenantSeed } from "../../../src/index.ts";

/**
 * OP-04: hendelsesløkken med ekte api-, worker- og Postgres-prosesser; GitHub er eneste ytre grense (fake). Produsenten leser Actions og åpner hendelsen i eierens virksomhetsrom, eieren korrelerer og
 * diagnostiserer, reparasjonen (klasse D: signert eierøkt) lager kodejobben, eieren driver overgangene, og en ny vellykket kjøring lukker hendelsen med bekreftet bevis.
 * Virksomhetsrommet for eierens tenant finnes ikke i standard-seed: flyten oppretter det med setningen fra `docs/runbooks/WPUI1_OWNER_UI.md` §4 trinn 5 (dokumentert eier-/driftshandling).
 *
 * Bevist: produsent -> hendelse -> korrelasjon -> diagnose -> reparasjon -> overgang -> automatisk løsning, alt med varig historikk; portene (tale-kanal uten step-up, tom testkommando,
 * selvpåstått VERIFIED, ulovlig overgang, annen tenant) nekter uten jobb eller statusendring; kodejobben feiler lukket uten vertsløper.
 * IKKE bevist: Docker-utførelse (harnessen nekter prosesstart, så det finnes ingen Docker-fake); eierens `/infra/execution/mutate` er kun prøvd til den ærlige FAILED-journalen uten Docker.
 * Kodejobbens utførelse er OP-05. Sentry-, skymål- og leverandørprodusentene kjøres ikke mot ytre tjenester.
 */
const flow = defineFlow("OP-04");

const REPO = "sysflow/app";
const GITHUB_TOKEN = `sys-gh-${randomBytes(12).toString("hex")}`;
const TITLE = `Utrulling feilet: ${REPO} (main)`;
const SHA = { good: "1".repeat(40), bad: "2".repeat(40), fixed: "3".repeat(40) } as const;
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const RUNS = [
  { id: 1000, conclusion: "success" as const, headSha: SHA.good, createdAt: minutesAgo(180) },
  { id: 1001, conclusion: "failure" as const, headSha: SHA.bad, createdAt: minutesAgo(60) }
];

interface Incident {
  incident_id: string;
  title: string;
  status: string;
  severity: string;
  phase: string;
}
interface Detail {
  incident: Incident;
  transitions: Array<{ from_status: string | null; to_status: string; actor_kind: string; evidence_ref: string | null }>;
  evidence: Array<{ evidence_id: string; source_type: string; status: string; summary: string; truth_no: string }>;
}

describe(`${flow.id} hendelsesløkken: feilet utrulling til løst hendelse`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let device: OwnerDevice;
  let deviceB: OwnerDevice;
  let personalGrant: string;
  let grant: string;
  let voiceGrant: string;
  let grantB: string;
  let incidentId = "";
  let taskId = "";

  /** POST med det signerte grantet i kroppen (ruten leser identitet, tenant og rom fra det, aldri fra feltene). */
  const post = (who: OwnerDevice, token: string, path: string, body: Record<string, unknown> = {}) => who.post(path, { grant_token: token, ...body });
  const ownerPost = (path: string, body: Record<string, unknown> = {}) => post(device, grant, path, body);
  const incidents = async (): Promise<Incident[]> => {
    const res = await ownerPost("/incidents/list", { status: "all" });
    expect(res.status, res.text).toBe(200);
    return (res.body as { incidents: Incident[] }).incidents;
  };
  const detail = async (): Promise<Detail> => {
    const res = await ownerPost("/incidents/get", { incident_id: incidentId });
    expect(res.status, res.text).toBe(200);
    return res.body as Detail;
  };
  const tasks = (tenant: TenantSeed) => system.rows.of("tasks", tenant.tenantId);

  beforeAll(async () => {
    system = await System.create({ label: "op04" });
    system.scanner.addCanary("github_token", GITHUB_TOKEN);
    owner = system.db.owner;
    tenantB = await system.db.addTenant("Op04B");
    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('business-sys-op04-b', $1, 'business')", [tenantB.tenantId]);
    await settleDailySchedulers(system.db.adminPool);
    system.vendors.github.setRepo(REPO, { runs: RUNS });
    await system.startWorker({ flags: { JARVIS_INCIDENT_PRODUCERS_ENABLED: "true", JARVIS_GIT_ALLOWED_REPOS: REPO, JARVIS_GITHUB_TOKEN: GITHUB_TOKEN } });
    api = await system.startApi({
      flags: {
        JARVIS_INCIDENT_PRODUCERS_ENABLED: "true",
        JARVIS_INCIDENT_PRODUCERS_INTERVAL_MS: "60000",
        JARVIS_INCIDENT_DEPLOY_REPOS: REPO,
        JARVIS_GIT_ALLOWED_REPOS: REPO,
        JARVIS_GITHUB_TOKEN: GITHUB_TOKEN
      }
    });
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-op04", kind: "windows" });
    personalGrant = await device.authorize();
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-op04-b", kind: "windows" });
    grantB = await deviceB.authorize({ memorySpace: "business" });
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("produsenten leser Actions-kjøringene og åpner én hendelse for den feilede utrullingen: eieren ser den i driftsoversikten", async () => {
    await until("deployment_incident", async () => {
      const overview = await post(device, personalGrant, "/infra/overview");
      expect(overview.status, overview.text).toBe(200);
      return overview.text.includes(TITLE);
    }, 80_000, 2000);
    const listed = system.vendors.github.requests.filter((r) => r.route === "runs");
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((r) => r.authorizationPresent && r.query.includes("branch=main"))).toBe(true);
    const deployments = await system.rows.of("deployments", owner.tenantId);
    expect(deployments.map((d) => [d["repo"], d["ref"], d["workflow_run_id"], d["status"]]).sort()).toEqual([[REPO, "main", "1000", "success"], [REPO, "main", "1001", "failure"]]);
    const stored = await system.rows.of("incidents", owner.tenantId);
    expect(stored.map((i) => [i["title"], i["status"], i["severity"], i["memory_space_id"]])).toEqual([[TITLE, "open", "high", "business"]]);
  }, 120_000);

  flow.step("virksomhetsrommet må opprettes av drift før livssyklusen kan brukes (standard-seed lager kun personlig rom), deretter leser eieren hendelsen med bevis", async () => {
    const refused = await device.tryAuthorize({ memorySpace: "business" });
    expect([refused.ok, refused.ok ? "" : refused.status]).toEqual([false, 403]);
    await system.db.adminPool.query(
      `INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-${owner.tenantId}-business', '${owner.tenantId}', 'business') ON CONFLICT (tenant_id, space) DO NOTHING`
    );
    grant = await device.authorize({ memorySpace: "business" });
    const voice = await device.tryAuthorize({ channel: "voice", memorySpace: "business" });
    if (!voice.ok) throw new Error(`voice_grant_refused:${voice.status}`);
    voiceGrant = voice.grant;

    const list = await incidents();
    expect(list.map((i) => [i.title, i.status, i.severity])).toEqual([[TITLE, "open", "high"]]);
    incidentId = list[0]!.incident_id;
    const found = await detail();
    expect(found.evidence.map((e) => [e.source_type, e.status])).toEqual([["deployment", "PROVISIONAL"]]);
    expect(found.evidence[0]!.summary).toContain(SHA.bad.slice(0, 12));
    expect(found.transitions.map((t) => [t.from_status, t.to_status, t.actor_kind])).toEqual([[null, "open", "producer"]]);
  });

  flow.step("eieren korrelerer mot utrullinger og database og fører en diagnose på beviset (eierens konklusjon kan aldri være bekreftet)", async () => {
    const correlation = await ownerPost("/incidents/correlate", { incident_id: incidentId, repo: REPO });
    expect(correlation.status, correlation.text).toBe(200);
    expect(correlation.text).toContain(SHA.bad);
    const db = await ownerPost("/incidents/correlate/db", { window_start: minutesAgo(90), window_end: minutesAgo(0) });
    expect(db.status, db.text).toBe(200);

    const evidenceId = (await detail()).evidence[0]!.evidence_id;
    const diagnosis = await ownerPost("/incidents/diagnosis/create", { incident_id: incidentId, conclusion: "sys-op04: bygget feiler etter siste endring", source: "owner", supporting_evidence_ids: [evidenceId] });
    expect(diagnosis.status, diagnosis.text).toBe(200);
    expect((diagnosis.body as { diagnosis: { status: string } }).diagnosis.status).not.toBe("VERIFIED");
    const diagnoses = await ownerPost("/incidents/diagnosis/list", { incident_id: incidentId });
    expect((diagnoses.body as { diagnoses: unknown[] }).diagnoses).toHaveLength(1);
  });

  flow.negative("uten signert eierkanal, uten ekte testkommando, med selvpåstått VERIFIED eller ulovlig overgang skjer ingenting", async () => {
    const repair = { incident_id: incidentId, repo_url: `https://github.com/${REPO}.git`, goal: "sys-op04: rett bygget", test_command: ["pnpm", "test"] };
    const byVoice = await post(device, voiceGrant, "/incidents/repair", repair);
    expect([byVoice.status, (byVoice.body as { reason?: string }).reason]).toEqual([403, "step_up_required:channel_voice_not_allowed"]);
    const dockerByVoice = await post(device, voiceGrant, "/infra/execution/mutate", { target: "jarvis-sentinel-op04", action: "stop_container", idempotency_key: "sys-op04-voice" });
    expect([dockerByVoice.status, (dockerByVoice.body as { error?: string }).error]).toEqual([403, "step_up_required"]);
    const vacuous = await ownerPost("/incidents/repair", { ...repair, test_command: [] });
    expect(vacuous.status, vacuous.text).toBe(400);
    expect((vacuous.body as { reason?: string }).reason).toMatch(/^repair_/);
    const claimed = await ownerPost("/incidents/evidence/add", { incident_id: incidentId, source_type: "owner_statement", status: "VERIFIED", summary: "sys-op04 påstand", observed_at: minutesAgo(1) });
    expect(claimed.status, claimed.text).toBe(400);
    expect((claimed.body as { error?: string }).error).toBe("evidence_rejected");
    const illegal = await ownerPost("/incidents/transition", { incident_id: incidentId, action: "start_mitigation", reason: "sys-op04 ulovlig fra åpen" });
    expect(illegal.status, illegal.text).toBe(409);

    expect(await tasks(owner)).toEqual([]);
    expect(await system.rows.of("infra_executions", owner.tenantId)).toEqual([]);
    const after = await detail();
    expect([after.incident.status, after.transitions.length, after.evidence.length]).toEqual(["open", 1, 1]);
  });

  flow.step("klasse D-reparasjonen fra eierens signerte økt lager kodejobben, hendelsen går til avbøting foreslått, og jobben feiler lukket uten vertsløper", async () => {
    const res = await ownerPost("/incidents/repair", { incident_id: incidentId, repo_url: `https://github.com/${REPO}.git`, goal: "sys-op04: rett bygget", test_command: ["pnpm", "test"] });
    expect(res.status, res.text).toBe(200);
    taskId = (res.body as { task_id: string }).task_id;
    expect(taskId.startsWith(`inc-repair-${incidentId}-`)).toBe(true);
    const after = await detail();
    expect(after.incident.status).toBe("repair_proposed");
    expect(after.transitions.at(-1)).toMatchObject({ from_status: "open", to_status: "repair_proposed", actor_kind: "repair", evidence_ref: taskId });

    const task = await until("repair_task_done", async () => (await tasks(owner)).find((t) => t["task_id"] === taskId && t["status"] !== "created" && t["status"] !== "running"), 60_000, 250);
    expect(task).toMatchObject({ status: "failed", owner_person_id: owner.personId });
    expect(String(task["last_error"])).toContain("job_container_runner_not_configured");
    expect((task["contract"] as { agent_profile: string }).agent_profile).toBe("coding");
  }, 90_000);

  flow.step("uten Docker journalføres eierens mutasjon ærlig som FEILET, og eieren tar over hendelsen (varig overgang)", async () => {
    const mutate = await ownerPost("/infra/execution/mutate", { target: "jarvis-sentinel-op04", action: "stop_container", idempotency_key: "sys-op04-stop", incident_id: incidentId });
    expect(mutate.status, mutate.text).toBe(200);
    expect((mutate.body as { execution: { verification_outcome: string } }).execution.verification_outcome).toBe("FAILED");
    const executions = await system.rows.of("infra_executions", owner.tenantId);
    expect(executions.map((e) => [e["risk_class"], e["verification_outcome"], e["incident_id"], e["person_id"]])).toEqual([["D", "FAILED", incidentId, owner.personId]]);

    const started = await ownerPost("/incidents/transition", { incident_id: incidentId, action: "start_mitigation", reason: "sys-op04: jeg retter det manuelt" });
    expect(started.status, started.text).toBe(200);
    const after = await detail();
    expect(after.incident.status).toBe("repair_in_progress");
    expect(after.transitions.at(-1)).toMatchObject({ to_status: "repair_in_progress", actor_kind: "owner" });
  });

  flow.step("en ny vellykket kjøring lukker hendelsen: produsenten re-måler og fører bekreftet bevis og en overgang", async () => {
    system.vendors.github.setRepo(REPO, { runs: [...RUNS, { id: 1002, conclusion: "success", headSha: SHA.fixed, createdAt: minutesAgo(0) }] });
    const done = await until("incident_resolved", async () => {
      const found = await detail();
      return found.incident.status === "resolved" && found;
    }, 150_000, 1000);
    expect(done.transitions.at(-1)).toMatchObject({ from_status: "repair_in_progress", to_status: "resolved", actor_kind: "producer" });
    expect(done.evidence.some((e) => e.status === "VERIFIED" && e.summary.includes(SHA.fixed.slice(0, 12)))).toBe(true);
    expect((await system.rows.of("deployments", owner.tenantId)).map((d) => d["workflow_run_id"]).sort()).toEqual(["1000", "1001", "1002"]);
    expect((await incidents()).map((i) => [i.title, i.status])).toEqual([[TITLE, "resolved"]]);
  }, 180_000);

  flow.tenantProbe("en annen tenant ser ingen hendelse, kan ikke lese, endre, reparere eller utføre noe mot eierens hendelse, og får ingen egne rader", async () => {
    const list = await post(deviceB, grantB, "/incidents/list", { status: "all" });
    expect([list.status, (list.body as { incidents: unknown[] }).incidents]).toEqual([200, []]);
    const get = await post(deviceB, grantB, "/incidents/get", { incident_id: incidentId });
    expect(get.status).toBe(404);
    const correlate = await post(deviceB, grantB, "/incidents/correlate", { incident_id: incidentId, repo: REPO });
    expect(correlate.status).toBe(404);
    for (const [path, body] of [
      ["/incidents/transition", { incident_id: incidentId, action: "reopen", reason: "sys-op04 fra b" }],
      ["/incidents/repair", { incident_id: incidentId, repo_url: `https://github.com/${REPO}.git`, goal: "sys-op04", test_command: ["pnpm", "test"] }],
      ["/infra/execution/mutate", { target: "jarvis-sentinel-op04", action: "stop_container", idempotency_key: "sys-op04-b" }]
    ] as const) {
      const res = await post(deviceB, grantB, path, body);
      expect([res.status, (res.body as { error?: string }).error], path).toEqual([403, "owner_required"]);
    }
    for (const table of ["incidents", "tasks", "infra_executions", "deployments"]) expect(await system.rows.of(table, tenantB.tenantId), table).toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["incidents", "incident_evidence", "incident_transitions", "deployments", "infra_executions"]) expect(report.populated, table).toContain(table);
    expect((await detail()).incident.status).toBe("resolved");
  });

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen udekkede feillinjer", async () => {
    const denials = await system.startupFailures();
    expect(denials).toHaveLength(3);
    const reason = "bevisst utløst avslag i de negative stegene over (api-et logger avviste domenekall)";
    for (const [code, error] of [
      ["evidence_rejected", "truth_verified_requires_deterministic_basis"],
      ["transition_rejected", "invalid_incident_transition:open->repair_in_progress"],
      ["correlation_failed", "incident_not_found"]
    ] as const) system.allowStderr({ msg: "route_domain_failure", match: { code, error }, reason });
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`OP-04 timings ${JSON.stringify(system.timings)}`);
  });
});
