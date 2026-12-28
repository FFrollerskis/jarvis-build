import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  API_SRC_DIR, OwnerDevice, REPO_ROOT, System, defineFlow, extractRouteLiterals, probeRoute, routeKey, until, type ApiHandle, type HttpResult, type ManagedProcess, type TenantSeed
} from "../../../src/index.ts";
import {
  BASELINE_ROUTES_PATH, allowProbeRefusals, allowQ48, approveCloudAi, destructiveStatements, firstKnowledgeSync, gitStatus, normalized, runDailyJobs, sourcedRoutes, withoutFlags
} from "../../support/full-flow.ts";
import { platformDbFlags, prepareFullRuntime, type FullRuntime } from "../../support/full-runtime.ts";
import { extractionReply, modelIdle, textOf } from "../../support/memory-flow.ts";
import { PROBES, PROBE_SLACK_CHANNEL, PROBE_SLACK_TEAM, type ProbeId, type Victim } from "../../support/tenant-probes.ts";

/**
 * XX-04 (DELBEVIS): tilbakerulling. Systemet kjøres i `full` (migrering, api og worker), eieren skriver data, og så startes SAMME database på nytt uten et eneste flagg (flaggregisteret avgjør hva et flagg er;
 * tilkoblinger og nøkler står igjen, slik det er når eieren tar flaggene ut av miljøet sitt), og til slutt helt uten tilkoblinger og nøkler.
 *
 * Bevist: ny migrering med baseline-miljøet endrer ikke skjema, policyer eller rettigheter og fjerner ingen rad; ingen migrering sletter eller omdøper noe; api og worker starter uten feillinjer; rutetabellen
 * er lik main-fixturen; rutene bare full har svarer 404 også med gyldig grant; data fra full leses i baseline uten serverfeil; en jobb som lå i kø ved tilbakerullingen kjøres ferdig; chatten virker.
 * IKKE bevist: tale- og nettlesergatewayen startes ikke (som i XX-02), så deres tilbakerulling er ikke prøvd; flaggene registeret gir unntak for er aldri slått på.
 */
const flow = defineFlow("XX-04");

const MARK = "omegakvarts";
const QUARANTINE = "omegakarantene";
const DONE_TASK = "task-sys-xx04-done";
const QUEUED_TASK = "task-sys-xx04-queued";

interface FixtureRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly status: number;
  readonly error?: string;
}

const fixture = (): readonly FixtureRoute[] => (JSON.parse(readFileSync(BASELINE_ROUTES_PATH, "utf8")) as { routes: FixtureRoute[] }).routes;

function logEvents(text: string): Array<Record<string, unknown>> {
  return text.split("\n").flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return [];
    try {
      const value: unknown = JSON.parse(trimmed);
      return typeof value === "object" && value !== null ? [value as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

/** Første streng-verdi under `key` hvor som helst i svaret. */
function deepFind(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
    if (name === key && typeof child === "string" && child.length > 0) return child;
    const found = deepFind(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

describe(`${flow.id} tilbakerulling: full til baseline på samme database`, () => {
  let system: System;
  let runtime: FullRuntime;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let web: OwnerDevice;
  let owner: TenantSeed;
  let grant = "";
  let treeBefore = "";
  const ids = new Map<ProbeId, string>();
  let countsBefore = new Map<string, number>();
  let schemaBefore = "";

  /** Eierens egne objekter (leses etter tilbakerullingen). */
  const self: Victim = { get tenantId() { return owner.tenantId; }, get personId() { return owner.personId; }, deviceId: "dev-xx04-web", id: (kind) => ids.get(kind) ?? `sys-ingen-xx04-${kind}` };

  /** Grensene i api-et er ekte (120 per enhet og 600 per adresse i minuttet): når en nås, flyttes klokken forbi vinduet og forespørselen sendes på nytt. */
  async function throttled<T extends { readonly status: number }>(request: () => Promise<T>): Promise<T> {
    const first = await request();
    if (first.status !== 429) return first;
    await api.proc.shiftTime(61_000);
    return request();
  }

  const post = (path: string, body: Record<string, unknown>): Promise<HttpResult> => throttled(() => web.post(path, { grant_token: grant, ...body }));

  async function call(path: string, action: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<HttpResult> {
    const res = await post(path, { action, parameters, ...extra });
    expect(res.status, `${path} ${action}: ${res.text.slice(0, 400)}`).toBe(200);
    return res;
  }

  const remember = (kind: ProbeId, res: HttpResult, field: string): void => {
    const id = deepFind(res.body, field);
    expect(id, `${field} mangler i svaret ${res.text.slice(0, 400)}`).toBeDefined();
    ids.set(kind, id as string);
  };

  const submitTask = async (taskId: string, goal: string): Promise<void> => {
    const res = await post("/tasks/submit", {
      contract: {
        task_id: taskId, owner_person_id: owner.personId, tenant_id: owner.tenantId, goal, acceptance_criteria: ["jobben leverer et svar"],
        input: { data: { prompt: `${goal} kort.`, purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false, tools: false }, trust_level: "internal", provenance: `owner_route:${taskId}` },
        allowed_tools: [], allowed_memory_spaces: [owner.memorySpaceId], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 300, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
      }
    });
    expect(res.status, res.text).toBe(200);
  };

  const taskStatus = async (taskId: string): Promise<string | undefined> => {
    const row = (await system.rows.of("tasks", owner.tenantId, { column: "task_id", value: taskId }))[0];
    return row === undefined ? undefined : String(row["status"]);
  };

  const taskEnded = (taskId: string): Promise<string> =>
    until(`jobben ${taskId} ferdig`, async () => {
      const status = await taskStatus(taskId);
      return status !== undefined && ["completed", "failed", "cancelled"].includes(status) ? status : undefined;
    }, 60_000, 250);

  /** Antall rader per tabell (admin): en tilbakerulling får aldri fjerne noe. */
  async function rowCounts(): Promise<Map<string, number>> {
    const tables = (await system.db.adminPool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1")).rows as Array<{ table_name: string }>;
    const counts = new Map<string, number>();
    for (const { table_name } of tables) counts.set(table_name, ((await system.db.adminPool.query(`SELECT count(*)::int AS n FROM public."${table_name}"`)).rows[0] as { n: number }).n);
    return counts;
  }

  const shrunk = (before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): string[] =>
    [...before].filter(([table, count]) => (after.get(table) ?? -1) < count).map(([table, count]) => `${table}: ${count} -> ${after.get(table) ?? "borte"}`);

  /** Skjemaet slik databasen beskriver det: kolonner, indekser, radpolicyer og rettigheter. */
  async function schema(): Promise<string> {
    const queries = [
      "SELECT table_name, column_name, data_type, is_nullable, coalesce(column_default, '') AS d FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2",
      "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2",
      "SELECT tablename, policyname, cmd, coalesce(qual, '') AS q, coalesce(with_check, '') AS w, roles::text AS r FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2",
      "SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' ORDER BY 1, 2, 3"
    ];
    const parts: string[] = [];
    for (const query of queries) parts.push(JSON.stringify((await system.db.adminPool.query(query)).rows));
    return parts.join("\n");
  }

  /** Feillinjer fra prosessene som ble startet ETTER tilbakerullingen (navnet begynner med prefikset). */
  const failuresAfter = async (prefix: "baseline" | "bare"): Promise<string[]> =>
    (await system.startupFailures()).filter((line) => line.startsWith(`api-${prefix}:`) || line.startsWith(`worker-${prefix}:`));

  /** Hver rute i fixturen uten identitet: status og feilkode skal være som i XX-01. */
  async function tableMismatches(): Promise<string[]> {
    const mismatches: string[] = [];
    for (const row of fixture()) {
      const got = await throttled(() => probeRoute(api.baseUrl, row));
      if (got.status !== row.status || (got.error ?? null) !== (row.error ?? null)) mismatches.push(`${routeKey(row)}: forventet ${row.status}/${row.error ?? "-"}, fikk ${got.status}/${got.error ?? "-"}`);
    }
    return mismatches;
  }

  async function healthy(): Promise<void> {
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    for (const path of ["/health", "/ready"]) {
      const res = await fetch(`${api.baseUrl}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.json()).toMatchObject({ status: "ok", service: "jarvis-api", checks: { database: "ok" } });
    }
  }

  /** En ny klient mot det nye api-et med SAMME enhetsnøkkel: enheten er registrert i databasen, ingenting registreres på nytt. */
  async function signIn(): Promise<void> {
    web = OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-xx04-web", key: web.key });
    grant = await web.authorize({ channel: "web" });
  }

  beforeAll(async () => {
    treeBefore = gitStatus();
    const platform = platformDbFlags();
    system = await System.create({ label: "xx04", profile: "full", migrateFlags: platform.flags });
    runtime = await prepareFullRuntime(system, { platformPassword: platform.password });
    owner = system.db.owner;
    api = await system.startApi({ flags: runtime.api });
    worker = await system.startWorker({ flags: runtime.worker });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-xx04-web", kind: "web_browser" });
    grant = await web.authorize({ channel: "web" });
    await approveCloudAi(system, [owner.tenantId, runtime.orgTenantId], "doc-sys-xx04");
  }, 300_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("full kjører: eieren skriver data i kjernen og i det bare full har (kommunikasjon, familie, kunnskap), og de daglige jobbene går", async () => {
    await firstKnowledgeSync(system, worker, "notat.md");
    expect((await web.chat("hva kan du hjelpe meg med?", { grant })).status).toBe(200);
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "owner", content: `Eieren foretrekker ${MARK} om morgenen.`, keywords: [MARK] }));
    expect((await web.chat(`husk at jeg foretrekker ${MARK} om morgenen`, { grant })).status).toBe(200);
    // Uttrekket skjer etter svaret: vent til faktumet står i databasen før neste manussteg legges i køen, ellers kan et sent uttrekk spise det.
    await until("faktumet", async () => ((await system.db.adminPool.query("SELECT 1 FROM memory_items WHERE tenant_id = $1 AND content LIKE $2", [owner.tenantId, `%${MARK}%`])).rows.length > 0 ? true : undefined), 30_000, 250);
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "owner", content: `Eieren samler ${QUARANTINE} på loftet.`, keywords: [QUARANTINE] }));
    expect((await web.chat("noter at jeg har ryddet i dag", { grant })).status).toBe(200);
    const proposals = await until("karanteneforslaget", async () => {
      const res = await post("/memory/proposals", { action: "list_proposals", parameters: {} });
      return res.text.includes(QUARANTINE) ? res : undefined;
    }, 30_000, 500);
    remember("memory_item", proposals, "memory_item_id");

    remember("incident", await post("/incidents/create", { title: `Hendelse ${MARK}`, severity: "low" }), "incident_id");
    remember("risk", await call("/governance/mutate", "create_risk", { title: `Risiko ${MARK}`, description: "sys", severity: "low", probability: "low" }), "risk_id");
    remember("payment_intent", await call("/finance/actions", "create_payment_intent", {
      idempotency_key: "sys-xx04", purpose: `Faktura ${MARK}`, amount_ore: 12_300, currency: "NOK", vendor_name: `Leverandør ${MARK}`, account_code: "6540", provider: "stripe"
    }), "payment_intent_id");
    // En ventende godkjenning (klasse C) som ligger igjen når flaggene tas ut.
    remember("confirmation", await call("/finance/actions", "request", { tool: "finance.submit_payment_intent", payment_intent_id: self.id("payment_intent") }), "confirmation_id");

    await call("/comms/action", "authorize_account", { channel: "slack", account_ref: PROBE_SLACK_TEAM, provider: "slack" });
    await call("/comms/action", "send", { channel: "slack", account_ref: PROBE_SLACK_TEAM, recipient: PROBE_SLACK_CHANNEL, purpose: "transactional", purpose_basis: "existing_customer_relationship", text: `Beskjed ${MARK}` }, { idempotency_key: "sys-xx04" });

    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'shared') ON CONFLICT DO NOTHING", [`shared-sys-${owner.tenantId}`, owner.tenantId]);
    const sharedGrant = await web.authorize({ channel: "web", memorySpace: "shared" });
    const family = async (path: string, body: Record<string, unknown>): Promise<HttpResult> => {
      const res = await throttled(() => web.post(path, { grant_token: sharedGrant, ...body }));
      expect(res.status, `${path}: ${res.text.slice(0, 400)}`).toBe(200);
      return res;
    };
    await family("/personal/family/bootstrap", {});
    remember("list", await family("/personal/family/list/create", { name: `Liste ${MARK}` }), "list_id");
    await family("/personal/family/list/item/add", { list_id: self.id("list"), body: `Melk ${MARK}` });

    ids.set("task", DONE_TASK);
    await submitTask(DONE_TASK, `Oppsummer ${MARK}`);
    expect(await taskEnded(DONE_TASK)).toBe("completed");

    await until("kunnskapssynken", async () => {
      await worker.fireIntervals(25_000);
      const rows = await system.rows.of("knowledge_documents", owner.tenantId);
      return rows.length > 0 ? rows : undefined;
    }, 60_000, 2_000);

    const jobs = await runDailyJobs(system, api, runtime);
    expect(jobs.length, "de daglige jobbene har skrevet sine rader").toBeGreaterThan(5);
    await modelIdle(system);
  }, 240_000);

  flow.step("tilbakerulling starter: workeren stoppes, en jobb legges i kø gjennom full-api-et og blir liggende, så stoppes api-et", async () => {
    await worker.stop();
    await submitTask(QUEUED_TASK, `Følg opp ${MARK}`);
    expect(await taskStatus(QUEUED_TASK), "uten worker blir jobben liggende").toBe("created");
    await api.proc.stop();
    countsBefore = await rowCounts();
    schemaBefore = await schema();
    for (const table of ["memory_items", "incidents", "tasks", "audit_events", "knowledge_documents"]) expect(countsBefore.get(table) ?? 0, table).toBeGreaterThan(0);
  }, 60_000);

  flow.step("migreringen med baseline-miljøet mot full-databasen går igjennom: skjema, policyer og rettigheter er uendret og ingen rad er borte", async () => {
    const output = await system.db.runAdminCli({ entry: "migrate-main.ts", args: [], profile: "baseline" });
    expect(output).toContain("migrations_complete");
    expect(await schema()).toBe(schemaBefore);
    expect(shrunk(countsBefore, await rowCounts())).toEqual([]);
  }, 120_000);

  flow.step("api og worker starter på samme database uten et eneste flagg, uten feillinjer, med flagg-AV-atferd, og kjører jobben fra køen ferdig", async () => {
    const rolledApi = withoutFlags(runtime.api);
    const rolledWorker = withoutFlags(runtime.worker);
    expect(Object.keys(rolledApi).length, "tilkoblinger og nøkler står igjen").toBeGreaterThan(20);
    expect(Object.keys(rolledWorker).length, "flagg er faktisk tatt ut").toBeLessThan(Object.keys(runtime.worker).length);
    api = await system.startApi({ name: "api-baseline", profile: "baseline", flags: rolledApi, earlyClock: true });
    worker = await system.startWorker({ name: "worker-baseline", profile: "baseline", flags: rolledWorker });
    await healthy();
    expect(await taskEnded(QUEUED_TASK)).toBe("completed");
    const apiEvents = logEvents(api.proc.output());
    const event = (msg: string, events: Array<Record<string, unknown>> = apiEvents): Record<string, unknown> => events.find((entry) => entry["msg"] === msg) ?? { missing: msg };
    expect(event("restricted_context_guard")).toMatchObject({ enabled: false });
    expect(event("council_proposals")).toMatchObject({ enabled: false });
    expect(event("incident_producers_disabled")).toMatchObject({ msg: "incident_producers_disabled" });
    expect(event("executive_queue_owner")).toMatchObject({ owner: "worker" });
    expect(event("knowledge_sources", logEvents(worker.output()))).toMatchObject({ configured: 0 });
    expect(await failuresAfter("baseline")).toEqual([]);
  }, 180_000);

  flow.step("rutetabellen etter tilbakerullingen er lik main-fixturen (XX-01): hver rute svarer uten identitet som før flaggene ble slått på", async () => {
    const code = extractRouteLiterals(readFileSync(join(API_SRC_DIR, "server.ts"), "utf8"));
    expect(code.map(routeKey).sort()).toEqual(fixture().map(routeKey).sort());
    expect(await tableMismatches()).toEqual([]);
    // Som i XX-01: sondene uten identitet mot de fire finans-webhookene logger faste avslag. Linjene vises før de tillates, og ingen annen linje finnes.
    const lines = await failuresAfter("baseline");
    expect(lines.filter((line) => line.includes("finance_webhook_refused")).length).toBeGreaterThanOrEqual(4);
    allowProbeRefusals(system);
    expect(await failuresAfter("baseline")).toEqual([]);
  }, 180_000);

  flow.negative("rutene bare full har svarer 404 også for eieren med gyldig grant, og ingen migrering sletter eller omdøper noe som finnes", async () => {
    await signIn();
    const mounted = new Set(fixture().filter((row) => row.status !== 404).map((row) => normalized(row.path)));
    const fullOnly = [...sourcedRoutes()].filter((path) => !mounted.has(path)).sort();
    expect(fullOnly.length, "full har mange ruter baseline ikke har (ellers er kontrollen tom)").toBeGreaterThan(50);
    expect(fullOnly).toEqual(expect.arrayContaining(["/comms/action", "/personal/family/lists", "/webhooks/comms/slack"]));
    expect(fullOnly).not.toContain("/control/center");
    const answered: string[] = [];
    for (const path of fullOnly) {
      const get = await throttled(async () => fetch(`${api.baseUrl}${path}`, { headers: { authorization: `Bearer ${grant}` }, redirect: "manual", signal: AbortSignal.timeout(30_000) }));
      if (get.status !== 404) answered.push(`GET ${path} -> ${get.status}`);
      const res = await post(path, {});
      if (res.status !== 404) answered.push(`POST ${path} -> ${res.status} ${res.text.slice(0, 120)}`);
    }
    expect(answered).toEqual([]);

    // Additive migreringer: detektoren finner det den skal (og ikke det den ikke skal), og ingen av migreringene har noe slikt.
    for (const sql of ["DROP TABLE t;", "ALTER TABLE t DROP COLUMN c;", "ALTER TABLE t DROP c;", "ALTER TABLE t RENAME TO u;", "TRUNCATE t;", "ALTER TABLE t ALTER COLUMN c TYPE bigint;"]) {
      expect(destructiveStatements(sql), sql).not.toEqual([]);
    }
    for (const sql of ["-- DROP TABLE t", "ALTER TABLE t DROP CONSTRAINT c;", "CREATE TRIGGER x BEFORE TRUNCATE ON t EXECUTE FUNCTION f();", "ALTER TABLE t ALTER COLUMN c DROP NOT NULL;"]) {
      expect(destructiveStatements(sql), sql).toEqual([]);
    }
    const dir = join(REPO_ROOT, "modules", "core", "src", "db", "migrations");
    const files = readdirSync(dir).filter((file) => file.endsWith(".sql"));
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((file) => destructiveStatements(readFileSync(join(dir, file), "utf8")).map((statement) => `${file}: ${statement}`))).toEqual([]);
  }, 180_000);

  flow.step("data fra full leses i baseline uten serverfeil: hver lesende rute, sidene og chatten; hendelser, risikoer, karantene og ventende godkjenning er der", async () => {
    const answers = new Map<string, string>();
    const failed: string[] = [];
    let read = 0;
    for (const row of fixture()) {
      if (row.status === 404) continue;
      const probe = PROBES[row.path];
      if (row.method === "GET") {
        const page = await throttled(async () => fetch(`${api.baseUrl}${row.path}`, { redirect: "manual" }));
        if (page.status !== 200) failed.push(`GET ${row.path} -> ${page.status}`);
        continue;
      }
      if (probe?.auth !== "grant") continue;
      for (const entry of probe.post ?? []) {
        if (entry.write === true || entry.global === true || entry.vendor === true) continue;
        const res = await post(row.path, entry.body(self));
        read += 1;
        answers.set(row.path, `${answers.get(row.path) ?? ""}\n${res.text}`);
        const notConfigured = res.status === 503 && res.text.includes("not_configured");
        if ((res.status >= 500 && !notConfigured) || res.status === 429 || res.status === 401) failed.push(`POST ${row.path} -> ${res.status} ${res.text.slice(0, 200)}`);
      }
    }
    expect(failed).toEqual([]);
    expect(read, "mange lesende kall (ellers er kontrollen tom)").toBeGreaterThan(25);
    expect(answers.get("/memory/proposals")).toContain(QUARANTINE);
    expect(answers.get("/incidents/list")).toContain(MARK);
    expect(answers.get("/incidents/get")).toContain(MARK);
    expect(answers.get("/governance/query")).toContain(MARK);
    expect(answers.get("/confirmations")).toContain(self.id("confirmation"));

    // Chatten bruker minnet fra full: faktumet er med i det modellen får.
    expect((await web.chat("ny samtale", { grant })).status).toBe(200);
    await modelIdle(system);
    const before = system.vendors.model.chatCalls.length;
    const reply = await web.chat("Hva foretrekker jeg om morgenen?", { grant });
    expect(reply.status, reply.text).toBe(200);
    const context = [reply.text, ...system.vendors.model.chatCalls.slice(before).map((entry) => textOf(entry))].join("\n");
    expect(context).toContain(MARK);
    expect(shrunk(countsBefore, await rowCounts())).toEqual([]);
    expect(await failuresAfter("baseline")).toEqual([]);
  }, 180_000);

  flow.step("også helt uten tilkoblinger og nøkler (XX-01-miljøet) starter samme database: ingen feillinjer, samme rutetabell, og dataene er der", async () => {
    await modelIdle(system);
    await worker.stop();
    await api.proc.stop();
    api = await system.startApi({ name: "api-bare", profile: "baseline", earlyClock: true });
    worker = await system.startWorker({ name: "worker-bare", profile: "baseline" });
    await healthy();
    expect(await tableMismatches()).toEqual([]);
    await signIn();
    expect((await post("/incidents/list", { status: "all" })).text).toContain(MARK);
    expect((await post("/memory/proposals", { action: "list_proposals", parameters: {} })).text).toContain(QUARANTINE);
    expect(await failuresAfter("bare")).toEqual([]);
    expect(shrunk(countsBefore, await rowCounts())).toEqual([]);
  }, 180_000);

  flow.step("til slutt: begge prosessene lever, arbeidstreet er urørt, ingen uventet utgående trafikk, ingen hemmeligheter i logg og bare forventede feillinjer", async () => {
    await healthy();
    expect(gitStatus()).toBe(treeBefore);
    // Hver tillatt linje er vist først (ellers ville en tillatelse kunne skjule en tom detektor): hjerteslagets første sjekk i full og Q-48 fra full-kjøringens daglige jobber (webhook-avslagene er vist i rutesteget).
    const lines = await system.startupFailures();
    for (const message of ["watchdog_heartbeat_selfcheck_failed", "support_inbox_sync_tenant_failed"]) {
      expect(lines.filter((line) => line.includes(message)).length, message).toBeGreaterThan(0);
    }
    system.allowStderr({ msg: "watchdog_heartbeat_selfcheck_failed", match: { silent_ticks: 1 }, reason: "hjerteslaget sjekker 15 s etter oppstart, før vakthundens første tikk (60 s)" });
    allowQ48(system, runtime.orgTenantId);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 120_000);
});
