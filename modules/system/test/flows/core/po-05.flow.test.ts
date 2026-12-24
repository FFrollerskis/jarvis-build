import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, SETTLED_BY, System, defineFlow, schedulerRows, settleDailySchedulers, sleep, unsettledSchedulerRows, until,
  type ApiHandle, type HttpResult, type ManagedProcess, type ModelCall, type ModelMessage, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * PO-05: bremsene på tvers av api OG worker: kill switch virker i api og worker, infra-modus er bevist i api. To lag, to ekte prosesser mot samme database, ingen leverandørnett utenom modell- og Telegram-fakene:
 *  1. Kill switch (den globale bremsen, `owner_control_state`): ALLE verktøykall nektes (`kill_switch_active`) i api (chat, ruter, Telegram-svar) og i worker (jobben som allerede kjører nektes ved
 *     neste verktøykall). En jobb som ligger i køen tas IKKE mens bremsen står (workeren leser bremsen før hvert claim), og utføres etter gjenåpningen. Å stanse virker fra alle eierflater, å åpne igjen
 *     krever step-up (klasse D). Resultatet står i policy- og revisjonsradene.
 *  2. Infra-modus (`/infra/pause|degrade|resume`): en SNEVRERE bryter som kun stanser infra-verktøyenes mutasjoner (pause: B/C/D, degrade: D); lesing og alle andre verktøy går som før.
 *     Beviset er klasse D-handlingen `postgres_ops.terminate_backend` (eierens egen database, uten leverandørnett: uten oppsatt database nektes den uansett lenger ned) og policy-radene.
 *     BEVIST KUN I API (alle infra-radene har process=api): en executive-jobb tilbyr aldri infra-verktøy og en coding-jobb krever Docker, så workerens side av infra-modus lar seg ikke kjøre hermetisk.
 *     Ledningen i `worker-main.ts` er i stedet låst av kildevakten `apps/api/test/wpsys2a-worker-infra-wiring.test.ts` (formen i koden, ikke en kjøring).
 * Modellen er skriptet (verktøykallet er `check_my_capabilities`, en intern lesing uten leverandør), og Telegram-fakene eier en innkommende kommando (`/status`) og svaret på den.
 * `check_my_capabilities` er eier-kun (`owner_only`): tenant b får derfor det nektet, og b sin egen verktøyjobb søker i b sitt eget minne (`search_my_memory`).
 */
const flow = defineFlow("PO-05");

const WEB_ID = "dev-po05-web";
const WATCH_ID = "dev-po05-watch";
const B_WEB_ID = "dev-po05-b-web";
const TOOL = "check_my_capabilities";
/** Verktøyet tenant b bruker i jobben sin: en ren lesing av b sitt eget minne, uten leverandør (`TOOL` er eier-kun). */
const MEMORY_TOOL = "search_my_memory";
const ASK_CHAT = "Hvilke tilkoblinger har du akkurat nå?";
const ANSWER = "Her er tilkoblingene (sys-fake).";
const STOP = "activate_kill_switch";
const REOPEN = "deactivate_kill_switch";
/** Så lenge modellens svar til den første jobben holdes tilbake: jobben er «i flukt» (status running) mens eieren stanser. */
const HOLD_MS = 8_000;
/** Ventetiden etter at jobben i flukt er ferdig, før den køede sjekkes: workeren drenerer hvert 2. sekund, så dette er minst tre runder. */
const DRAIN_WAIT_MS = 7_000;
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
// Komponert i kjøretid og ikke leverandørformet.
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(40_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));

interface Envelope {
  readonly trust: string;
  readonly source: string;
  readonly success: boolean;
  readonly error_category?: string;
  readonly provenance: { readonly tool_name: string };
}

interface Actor {
  readonly tenant: TenantSeed;
  readonly device: OwnerDevice;
  readonly grant: string;
}

interface InfraStatus {
  readonly infra_mode: { readonly mode: string; readonly reason?: string };
  readonly infra_mode_local: { readonly mode: string };
  readonly infra_mode_shared: { readonly mode: string } | null;
  readonly infra_mode_shared_readable: boolean;
  readonly infra_mode_in_sync: boolean;
}

/** Datakonvolutten et verktøyresultat har når modellen får det (`Rådata:` + JSON). */
function envelopeOf(message: ModelMessage | undefined): Envelope {
  expect(message?.role).toBe("tool");
  const text = String(message?.content);
  const marker = "Rådata:\n";
  const raw = text.slice(text.indexOf(marker) + marker.length);
  // Lokale modeller får rådata avkortet til 6000 tegn (`…[avkortet]`): feltene står før `data`, så en avkortet konvolutt leses fram til dit.
  const complete = raw.endsWith("…[avkortet]") ? `${raw.slice(0, raw.indexOf(',"data":'))}}}` : raw;
  return (JSON.parse(complete) as { jarvis_data_envelope: Envelope }).jarvis_data_envelope;
}

const toolMessages = (call: ModelCall | undefined): ModelMessage[] => (call?.messages ?? []).filter((m) => m.role === "tool");
/** `owner_control_state.changed_at` kommer som tekst («2026-12-17 04:48:12.164641+00»), policy- og revisjonsradene som Date. */
const ms = (value: unknown): number => (value instanceof Date ? value.getTime() : Date.parse(String(value).replace(" ", "T").replace(/\+00$/, "Z")));
const label = (row: Row): string => `${String(row["tool_id"])}.${String(row["action"])} ${String(row["decision"])} ${String(row["reason"])} ${String(row["process"])}`;
const payloadOf = (row: Row | undefined): Record<string, unknown> => (row?.["payload"] ?? {}) as Record<string, unknown>;

describe(`${flow.id} kill switch (api og worker) og infra-pause (api): verktøykall nektes, resume åpner igjen`, () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  let watch: OwnerDevice;
  let bWeb: OwnerDevice;
  let webGrant = "";
  let watchGrant = "";
  let bGrant = "";
  let jobSeq = 0;
  /** Jobben som legges i køen mens bremsen står: den tas først etter at eieren åpner igjen. */
  let queuedTaskId = "";
  /** Antall modellkall rett før gjenåpningen, der den køede jobbens to modellsteg legges inn. */
  let queuedCallsFrom = 0;
  /** Flaggene alle prosessene deler (modell-fakene, den lokale ruten, policy-journalen i databasen). */
  let commonFlags: Record<string, string> = {};

  const ownerActor = (): Actor => ({ tenant: owner, device: web, grant: webGrant });
  const bActor = (): Actor => ({ tenant: tenantB, device: bWeb, grant: bGrant });
  const policyOf = async (tenant: TenantSeed, where: (r: Row) => boolean = () => true): Promise<Row[]> => (await system.rows.policyDecisions(tenant.tenantId)).filter(where);
  const auditOf = async (tenant: TenantSeed, type: string, where: (r: Row) => boolean = () => true): Promise<Row[]> => (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === type && where(r));
  const killSwitchOn = async (): Promise<boolean> => (await system.rows.controlState("kill_switch")).length > 0;
  const infraRows = (): Promise<Row[]> => system.rows.controlState("infra_mode");
  const task = async (taskId: string, tenant: TenantSeed = owner): Promise<Row | undefined> => (await system.rows.of("tasks", tenant.tenantId, { column: "task_id", value: taskId }))[0];
  const act = (actor: Actor, action: string, parameters: Record<string, unknown> = {}): Promise<HttpResult> =>
    actor.device.post("/executive/mutate", { grant_token: actor.grant, action, parameters });
  /** Policy- og revisjonsradene skrives asynkront (db-sink): vent til minst `min` rader finnes. */
  const rowsWhen = (name: string, read: () => Promise<Row[]>, min: number, timeoutMs = 20_000): Promise<Row[]> =>
    until(name, async () => {
      const rows = await read();
      return rows.length >= min ? rows : undefined;
    }, timeoutMs, 200);
  const infraStatus = async (actor: Actor = ownerActor()): Promise<InfraStatus> => {
    const res = await actor.device.post("/infra/status", { grant_token: actor.grant });
    expect(res.status).toBe(200);
    return res.body as InfraStatus;
  };

  /** En ren intern lesing som jobb: kontrakten bygges som chattens delegering gjør det (lokal modell, kun den ene lese-handlingen). `claim` er tenanten kontrakten PÅSTÅR å tilhøre. */
  async function submitJob(name: string, options: { actor?: Actor; claim?: TenantSeed; tool?: string; memorySpace?: string } = {}): Promise<{ taskId: string; res: HttpResult }> {
    const actor = options.actor ?? ownerActor();
    const claim = options.claim ?? actor.tenant;
    jobSeq += 1;
    const taskId = `task-sys-po05-${name}-${jobSeq}`;
    const res = await actor.device.post("/tasks/submit", {
      grant_token: actor.grant,
      contract: {
        task_id: taskId,
        owner_person_id: claim.personId,
        tenant_id: claim.tenantId,
        goal: `Sjekk tilkoblingene (${name})`,
        acceptance_criteria: ["jobben leverer et svar"],
        input: {
          data: { prompt: "Sjekk hvilke tilkoblinger og kapabiliteter du har akkurat nå og oppsummer kort.", purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false, tools: true },
          trust_level: "internal",
          provenance: `owner_route:${taskId}`
        },
        allowed_tools: [options.tool ?? "executive.get_capability_status"],
        allowed_memory_spaces: [options.memorySpace ?? claim.memorySpaceId],
        allowed_network_targets: [],
        agent_profile: "executive",
        model_budget_ore: 300,
        retry_policy: { max_attempts: 1, backoff_seconds: 0 },
        max_steps: 6
      }
    });
    return { taskId, res };
  }
  const finished = (taskId: string, tenant: TenantSeed = owner, timeoutMs = 60_000): Promise<Row> =>
    until(`jobb ${taskId} ferdig`, async () => {
      const row = await task(taskId, tenant);
      return row !== undefined && ["completed", "failed", "cancelled"].includes(String(row["status"])) ? row : undefined;
    }, timeoutMs, 250);
  const resultText = (row: Row): string => String((row["result"] as { text?: string } | null)?.text);

  /** Workerens dempede logglinje når dreneringen hopper over en runde fordi bremsen er på. */
  const drainSkips = (): string[] => worker.allOutput().split("\n").filter((line) => line.includes('"sweep_skipped_kill_switch"') && line.includes('"executive-drain"'));
  /** Jobben er ikke tatt: fortsatt `created` uten worker og forsøk, og uten en eneste policy- eller revisjonsrad. */
  async function expectUntouched(taskId: string): Promise<void> {
    expect(await task(taskId), "jobben ligger fortsatt i køen").toMatchObject({ status: "created", worker_id: null, attempts: 0 });
    expect(await policyOf(owner, (r) => r["task_id"] === taskId)).toEqual([]);
    expect((await system.rows.audit(owner.tenantId)).filter((r) => r["task_id"] === taskId)).toEqual([]);
  }

  async function pollOffset(): Promise<number> {
    const res = await system.db.adminPool.query("SELECT COALESCE(max(next_offset), 0)::bigint AS next_offset FROM telegram_poll_state");
    return Number((res.rows[0] as { next_offset: string | number }).next_offset);
  }
  /** Eierens kommando i Telegram-chatten; venter til polleren har behandlet den (offset flyttet forbi), så «ingen svar» er et ekte utfall og ikke en rase. */
  async function telegramCommand(text: string): Promise<void> {
    const update = system.vendors.telegram.enqueueUpdate({ chatId: Number(TELEGRAM_CHAT_ID), fromId: Number(TELEGRAM_CHAT_ID), text });
    await until(`telegram-kommando ${text} behandlet`, async () => ((await pollOffset()) > update.update_id ? true : undefined), 40_000, 250);
  }
  const statusReplies = (): readonly string[] => system.vendors.telegram.sent.map((s) => s.text).filter((t) => t.startsWith("JARVIS STATUS"));
  const telegramSends = (): number => system.vendors.telegram.methods.filter((m) => m === "sendMessage").length;
  const telegramPolicy = (): Promise<Row[]> => policyOf(owner, (r) => r["tool_id"] === "telegram" && r["action"] === "notify");

  /** Én chat-tur der modellen ber om det interne lese-verktøyet. Returnerer svaret og modellkallene turen brukte. */
  async function chatTurn(): Promise<{ res: HttpResult; turn: ModelCall[] }> {
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: ANSWER });
    const before = system.vendors.model.chatCalls.length;
    const res = await web.chat(ASK_CHAT);
    return { res, turn: system.vendors.model.chatCalls.slice(before) as ModelCall[] };
  }
  /** Verktøyresultatet slik modellen så det i turens siste kall. */
  const lastToolEnvelope = (turn: readonly ModelCall[]): Envelope => envelopeOf(toolMessages(turn.at(-1)).at(-1));
  const sessionOf = (res: HttpResult): string => (res.body as { session_id: string }).session_id;

  beforeAll(async () => {
    system = await System.create({ label: "po05" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    system.vendors.model.setDefault({ kind: "reply", text: "Hei (sys-fake)." });
    commonFlags = { JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`, JARVIS_TOOL_TURN_MODEL: "off", JARVIS_POLICY_AUDIT_SINK: "db" };
    // Api-ets daglige jobber tar igjen dagens kjøringer 60 s etter oppstart (og avhenger da av klokkeslettet): de er ferdigmarkert FØR api-et starter, så flyten er uavhengig av både hastighet og klokkeslett.
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: { ...commonFlags, JARVIS_BACKGROUND_YIELD_MAX_MS: "0", JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN, JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID }
    });
    worker = await system.startWorker({ flags: commonFlags });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: WEB_ID, kind: "web_browser" });
    webGrant = await web.authorize({ channel: "web" });
    watch = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: WATCH_ID, kind: "watch" });
    watchGrant = await watch.authorize({ channel: "watch" });
    bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: B_WEB_ID, kind: "web_browser" });
    bGrant = await bWeb.authorize({ channel: "web" });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("oppstart: api og worker er oppe mot samme database, begge bremsene er åpne og Telegram-polleren snakker med fakene", async () => {
    expect(await system.startupFailures()).toEqual([]);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    expect(await killSwitchOn()).toBe(false);
    expect(await infraRows()).toEqual([]);
    expect(await infraStatus()).toMatchObject({ infra_mode: { mode: "NORMAL" }, infra_mode_shared_readable: true, infra_mode_in_sync: true });
    await until("Telegram-polleren spør etter oppdateringer", () => (system.vendors.telegram.methods.includes("getUpdates") ? true : undefined), 30_000, 250);
    const settled = await schedulerRows(system.db.adminPool);
    expect(settled.length, "alle api-ets daglige jobber er markert som kjørt i dag").toBeGreaterThanOrEqual(20);
    expect(settled.every((r) => r.claimed_by === SETTLED_BY)).toBe(true);
  });

  flow.step("åpen brems (api): chat-turen bruker verktøyet, policy sier ALLOW og revisjonsraden peker på avgjørelsen", async () => {
    const { res, turn } = await chatTurn();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: ANSWER, routed: "model" });
    expect(turn).toHaveLength(2);
    expect(turn[0]?.tools).toContain(TOOL);
    // SECFIX1 (F5): statuslesingene gjengir kuttede leverandørfeil, jobbfeil og hendelsestitler, så en vellykket konvolutt er `untrusted` (en nektelse fra bremsen er fortsatt `internal`, se de negative stegene under).
    expect(lastToolEnvelope(turn)).toMatchObject({ success: true, trust: "untrusted", source: "executive.get_capability_status", provenance: { tool_name: TOOL } });
    const session = sessionOf(res);
    const policy = await rowsWhen("policy ALLOW (api)", () => policyOf(owner, (r) => r["session_id"] === session && r["tool_id"] === "executive"), 1);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ decision: "ALLOW", reason: "class_a_read", capability_class: "A", action: "get_capability_status", process: "api", task_id: null });
    const executed = await rowsWhen("audit tool.executed (api)", () => auditOf(owner, "tool.executed", (r) => r["session_id"] === session && r["tool_id"] === "executive"), 1);
    expect(executed[0]).toMatchObject({ decision: "ALLOW", capability_class: "A", device_id: WEB_ID, process: "api", task_id: null });
    expect(payloadOf(executed[0])["policy_decision_id"]).toBe(policy[0]?.["decision_id"]);
  });

  flow.step("åpen brems (worker): en jobb i køen plukkes av workeren, verktøyet utføres og policy og revisjon skrives av worker-prosessen", async () => {
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: "Jobben er ferdig (sys-fake)." });
    const before = system.vendors.model.chatCalls.length;
    const { taskId, res } = await submitJob("open");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ task_id: taskId });
    const row = await finished(taskId);
    expect(row["status"]).toBe("completed");
    expect(row["result"]).toMatchObject({ text: "Jobben er ferdig (sys-fake).", tool_rounds: 1, provider: "gemma_local" });
    expect(String(row["worker_id"])).toMatch(/^worker-/);
    const turn = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    expect(turn).toHaveLength(2);
    expect(lastToolEnvelope(turn)).toMatchObject({ success: true, trust: "untrusted", source: "executive.get_capability_status" }); // som i api-steget over (SECFIX1 F5)
    const policy = await rowsWhen("policy ALLOW (worker)", () => policyOf(owner, (r) => r["session_id"] === `job:${taskId}`), 1);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ decision: "ALLOW", reason: "class_a_read", capability_class: "A", tool_id: "executive", action: "get_capability_status", process: "worker", task_id: taskId });
    const executed = await rowsWhen("audit tool.executed (worker)", () => auditOf(owner, "tool.executed", (r) => r["task_id"] === taskId), 1);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({ decision: "ALLOW", device_id: "jarvis-core", process: "worker", session_id: `job:${taskId}` });
    expect(payloadOf(executed[0])["policy_decision_id"]).toBe(policy[0]?.["decision_id"]);
  });

  flow.step("åpen brems (Telegram): eierens /status i chatten får svar via Telegram-fakene, og sendingen står i policy og revisjon", async () => {
    const sendsBefore = telegramSends();
    await telegramCommand("/status");
    const replies = await until("status-svar", () => (statusReplies().length > 0 ? statusReplies() : undefined), 20_000, 250);
    expect(replies).toHaveLength(1);
    expect(telegramSends()).toBe(sendsBefore + 1);
    expect(system.vendors.telegram.sent.at(-1)).toMatchObject({ chatId: TELEGRAM_CHAT_ID });
    const policy = await rowsWhen("policy ALLOW (telegram)", telegramPolicy, 1);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ decision: "ALLOW", reason: "class_b_reversible_internal", capability_class: "B", person_id: owner.personId, process: "api" });
    const executed = await rowsWhen("audit tool.executed (telegram)", () => auditOf(owner, "tool.executed", (r) => r["tool_id"] === "telegram" && r["action"] === "notify"), 1);
    expect(executed).toHaveLength(1);
    expect(payloadOf(executed[0])["policy_decision_id"]).toBe(policy[0]?.["decision_id"]);
  });

  flow.step("infra-modus: pause stanser infra-mutasjoner (klasse D) men ikke lesing eller andre verktøy, degrade stanser klasse D, resume åpner igjen", async () => {
    const infra = (path: "pause" | "degrade" | "resume"): Promise<HttpResult> => web.post(`/infra/${path}`, { grant_token: webGrant, reason: "sys-po05" });
    let n = 0;
    // Klasse D mot eierens egen database (uten leverandørnett): uten oppsatt database nektes den uansett lenger ned, så «åpen» betyr at forespørselen NÅR det neste laget.
    const mutateVia = (device: OwnerDevice, grant: string): Promise<HttpResult> => {
      n += 1;
      return device.post("/infra/cloud/mutate", {
        grant_token: grant,
        provider: "postgres_ops",
        action: "terminate_backend",
        parameters: { pid: 4242, database: "sys_unconfigured", backend_start: "2026-12-17T10:00:00.000Z" },
        idempotency_key: `sys-po05-infra-${n}`
      });
    };
    const mutate = (): Promise<HttpResult> => mutateVia(web, webGrant);
    const read = (): Promise<HttpResult> => web.post("/infra/cloud/read", { grant_token: webGrant, provider: "postgres_ops", action: "get_connections", parameters: {} });
    const outcomeOf = (res: HttpResult): { outcome: string; reason: string } => {
      expect(res.status).toBe(200);
      const execution = (res.body as { execution?: { verification_outcome?: string; provider_receipt?: { reason?: string } } }).execution;
      return { outcome: String(execution?.verification_outcome), reason: String(execution?.provider_receipt?.reason) };
    };
    const state = async (): Promise<{ mode: string; reason: string | undefined }> => {
      const rows = await infraRows();
      expect(rows.length <= 1).toBe(true);
      const stored = rows[0] === undefined ? undefined : (JSON.parse(String(rows[0]["reason"])) as { mode: string; reason?: string });
      if (rows[0] !== undefined) expect(rows[0]).toMatchObject({ control_target: "GLOBAL", actor_person_id: owner.personId });
      return { mode: stored?.mode ?? "NORMAL", reason: stored?.reason };
    };
    const NEXT_LAYER = { outcome: "FAILED", reason: "postgres_database_not_authorized" };
    const BLOCKED_PAUSED = { outcome: "FAILED", reason: "infra_paused" };
    const BLOCKED_DEGRADED = { outcome: "FAILED", reason: "infra_degraded_blocks_class_d" };

    // En andre api-prosess mot samme database (egen lokal modus, uten Telegram): en pause satt via den første skal stoppe også den, via den delte tilstanden og uten omstart.
    const second = await system.startApi({ name: "api2", flags: commonFlags });
    const web2 = web.via(second.baseUrl);
    const grant2 = await web2.authorize({ channel: "web" });
    const secondActor: Actor = { tenant: owner, device: web2, grant: grant2 };
    const mutate2 = (): Promise<HttpResult> => mutateVia(web2, grant2);

    // Åpen: klasse D går forbi infra-porten (og stopper på databaseoppsettet), lesing når legitimasjonssteget.
    expect(outcomeOf(await mutate())).toEqual(NEXT_LAYER);
    expect(outcomeOf(await mutate2())).toEqual(NEXT_LAYER);
    expect((await read()).body).toMatchObject({ ok: false, reason: "credential_unavailable" });

    const paused = await infra("pause");
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ state: { mode: "PAUSED", reason: "sys-po05" } });
    expect(await state()).toEqual({ mode: "PAUSED", reason: "sys-po05" });
    expect(await infraStatus()).toMatchObject({ infra_mode: { mode: "PAUSED", reason: "sys-po05" }, infra_mode_shared: { mode: "PAUSED" }, infra_mode_shared_readable: true, infra_mode_in_sync: true });
    expect(outcomeOf(await mutate()), "pause stanser infra-mutasjonen").toEqual(BLOCKED_PAUSED);
    // Den andre prosessen har fortsatt NORMAL som egen modus, men leser den delte tilstanden live og stanser også.
    expect(await infraStatus(secondActor)).toMatchObject({ infra_mode: { mode: "PAUSED" }, infra_mode_local: { mode: "NORMAL" }, infra_mode_shared: { mode: "PAUSED" } });
    expect(outcomeOf(await mutate2()), "den andre api-prosessen stanses av den delte tilstanden").toEqual(BLOCKED_PAUSED);
    expect((await read()).body, "lesing går som før (samme utfall som åpen)").toMatchObject({ ok: false, reason: "credential_unavailable" });
    const during = await chatTurn();
    expect(during.res.body, "andre verktøy går som før").toMatchObject({ reply: ANSWER });
    expect(lastToolEnvelope(during.turn)).toMatchObject({ success: true });

    const degraded = await infra("degrade");
    expect(degraded.body).toMatchObject({ state: { mode: "DEGRADED", reason: "sys-po05" } });
    expect(await state()).toEqual({ mode: "DEGRADED", reason: "sys-po05" });
    expect(outcomeOf(await mutate()), "degrade stanser klasse D").toEqual(BLOCKED_DEGRADED);
    expect(outcomeOf(await mutate2()), "også i den andre api-prosessen").toEqual(BLOCKED_DEGRADED);

    const resumed = await infra("resume");
    expect(resumed.body).toMatchObject({ state: { mode: "NORMAL" } });
    expect(await infraRows(), "resume fjerner den delte tilstanden").toEqual([]);
    expect(await infraStatus()).toMatchObject({ infra_mode: { mode: "NORMAL" }, infra_mode_shared_readable: true, infra_mode_in_sync: true });
    expect(outcomeOf(await mutate()), "resume åpner igjen").toEqual(NEXT_LAYER);
    expect(outcomeOf(await mutate2()), "og i den andre api-prosessen").toEqual(NEXT_LAYER);

    // Alt står i policy-radene (nektelsene er DENY med infra-grunn; resten er ALLOW), og modusbryterne er klasse B. Hver mutasjon er gjort via begge api-prosessene.
    const infraPolicy = await rowsWhen("infra-policy", () => policyOf(owner, (r) => r["tool_id"] === "postgres_ops" || r["tool_id"] === "infra"), 13);
    expect(infraPolicy.map(label).sort()).toEqual(
      [
        "infra.pause ALLOW class_b_reversible_internal api",
        "infra.degrade ALLOW class_b_reversible_internal api",
        "infra.resume ALLOW class_b_reversible_internal api",
        "postgres_ops.get_connections ALLOW class_a_read api",
        "postgres_ops.get_connections ALLOW class_a_read api",
        ...Array<string>(4).fill("postgres_ops.terminate_backend ALLOW class_d_sovereign_authority api"),
        ...Array<string>(2).fill("postgres_ops.terminate_backend DENY infra_paused api"),
        ...Array<string>(2).fill("postgres_ops.terminate_backend DENY infra_degraded_blocks_class_d api")
      ].sort()
    );
    const denied = await rowsWhen("infra-revisjon", () => auditOf(owner, "tool.denied", (r) => r["tool_id"] === "postgres_ops" && r["action"] === "terminate_backend"), 8);
    expect(denied.map((r) => String(r["reason"])).sort()).toEqual([
      ...Array<string>(2).fill("infra_degraded_blocks_class_d"),
      ...Array<string>(2).fill("infra_paused"),
      ...Array<string>(4).fill("postgres_database_not_authorized")
    ]);
    // Resten av flyten kjører med ÉN api-prosess og én worker.
    await second.proc.stop();
  });

  flow.step("kill switch (worker): jobben som allerede kjører nektes ved neste verktøykall, og jobben i køen tas ikke mens bremsen står", async () => {
    // Kun jobben i flukt får modellsteg her: den køede skal ikke tas, så dens to steg legges inn først rett før gjenåpningen (ingen steg blir liggende i fakens kø).
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }], delayMs: HOLD_MS }, { kind: "reply", text: "Jobb i flukt ferdig (sys-fake)." });
    const before = system.vendors.model.chatCalls.length;
    const running = await submitJob("in-flight");
    expect(running.res.status).toBe(200);
    await until("workeren har plukket jobben og venter på modellen", () => (system.vendors.model.chatCalls.length > before ? true : undefined), 30_000, 100);
    const queued = await submitJob("queued");
    queuedTaskId = queued.taskId;
    expect(queued.res.status).toBe(200);
    expect((await task(running.taskId))?.["status"], "den første jobben kjører").toBe("running");
    expect((await task(queued.taskId))?.["status"], "den andre ligger i køen (workeren tar én om gangen)").toBe("created");
    expect(await policyOf(owner, (r) => r["task_id"] === running.taskId || r["task_id"] === queued.taskId), "ingen av dem har gjort et verktøykall ennå").toEqual([]);

    const stop = await act(ownerActor(), STOP, { reason: "sys-po05 stans" });
    expect(stop.status).toBe(200);
    expect(stop.body).toMatchObject({ ok: true, data: { kill_switch: { active: true, reason: "sys-po05 stans", actor_person_id: owner.personId } } });
    const [stopRow] = await system.rows.controlState("kill_switch");
    expect(stopRow).toMatchObject({ control_target: "GLOBAL", reason: "sys-po05 stans", actor_person_id: owner.personId });

    const row = await finished(running.taskId);
    expect(row["status"]).toBe("completed");
    expect(resultText(row), "jobben svarer ærlig at verktøyet ble nektet, ikke med modellens løse tekst").toContain("kill_switch_active");
    expect(resultText(row)).not.toContain("sys-fake");
    expect(String(row["worker_id"])).toMatch(/^worker-/);

    // Jobben i flukt er ferdig, så workeren er ledig: flere drain-runder går likevel uten at den køede jobben tas.
    await sleep(DRAIN_WAIT_MS);
    await expectUntouched(queued.taskId);
    expect(drainSkips(), "workerens drenering leste bremsen og hoppet over runden").toHaveLength(1);
    // To modellkall i alt, begge fra jobben i flukt (verktøykall, så svar): den køede har ingen. Modellen så nektelsen som et datasvar.
    const turn = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    expect(turn).toHaveLength(2);
    expect(lastToolEnvelope(turn)).toMatchObject({ success: false, error_category: "kill_switch_active", trust: "internal", source: "executive.get_capability_status" });

    const policy = await rowsWhen("worker-nektelser", () => policyOf(owner, (r) => r["task_id"] === running.taskId), 1);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ decision: "DENY", reason: "kill_switch_active", tool_id: "executive", action: "get_capability_status", process: "worker", person_id: owner.personId, session_id: `job:${running.taskId}` });
    expect(ms(policy[0]?.["decided_at"]), "nektelsen kom ETTER at eieren stanset").toBeGreaterThan(ms(stopRow?.["changed_at"]));
    const audit = await rowsWhen("worker-revisjon", () => auditOf(owner, "tool.denied", (r) => r["task_id"] === running.taskId), 1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ decision: "DENY", reason: "kill_switch_active", device_id: "jarvis-core", process: "worker" });
    expect(payloadOf(audit[0])["policy_decision_id"]).toBe(policy[0]?.["decision_id"]);
    expect(await auditOf(owner, "tool.executed", (r) => r["task_id"] === running.taskId), "den utførte ingenting").toEqual([]);
  });

  flow.negative("kill switch (api): chat-verktøy, ny jobb, infra-pause og Telegram-svar nektes mens bremsen er på", async () => {
    expect(await killSwitchOn()).toBe(true);
    // Chat-tur: modellen ber om verktøyet, policy nekter, og svaret til eieren er ærlig om det.
    const chat = await chatTurn();
    expect(chat.res.status).toBe(200);
    expect(chat.res.body).toMatchObject({ routed: "model", reply: expect.stringContaining("kill_switch_active") });
    expect(chat.turn).toHaveLength(2);
    expect(lastToolEnvelope(chat.turn)).toMatchObject({ success: false, error_category: "kill_switch_active", trust: "internal", source: "executive.get_capability_status" });
    // En ny jobb tas ikke engang imot (ingen jobbrad), og infra-modus kan ikke endres under bremsen.
    const submit = await submitJob("denied");
    expect(submit.res.status).toBe(400);
    expect(submit.res.body).toMatchObject({ error: "task_rejected", reason: "kill_switch_active" });
    expect(await task(submit.taskId), "ingen jobbrad ble laget").toBeUndefined();
    const pause = await web.post("/infra/pause", { grant_token: webGrant, reason: "sys-po05 under bremsen" });
    expect(pause.status).toBe(403);
    expect(pause.body).toEqual({ decision: "DENY", reason: "kill_switch_active" });
    expect(await infraRows(), "pausen ble ikke lagret").toEqual([]);
    // Telegram: eierens /status får INGEN svar (sendingen nektes før den når nettverket), og api-et logger det ene linjen om det.
    const sendsBefore = telegramSends();
    const repliesBefore = statusReplies().length;
    await telegramCommand("/status");
    const lines = await until("telegram_send_failed", async () => {
      const found = (await system.startupFailures()).filter((line) => line.includes('"telegram_send_failed"') && line.includes("kill_switch_active"));
      return found.length > 0 ? found : undefined;
    }, 20_000, 250);
    expect(lines).toHaveLength(1);
    system.allowStderr({
      msg: "telegram_send_failed",
      match: { reason: "kill_switch_active" },
      reason: "Telegram-svaret på eierens /status nektes av policy mens kill switch er på, og avsenderen logger nektelsen"
    });
    expect(telegramSends(), "ingen sendMessage nådde Telegram").toBe(sendsBefore);
    expect(statusReplies()).toHaveLength(repliesBefore);

    // Alle fire nektelsene står i policy-radene (api-prosessen) med samme grunn. Gateway-stiene (chat-verktøyet, Telegram) har i tillegg en `tool.denied`-revisjonsrad som peker på avgjørelsen.
    const policy = await rowsWhen("nektelser (api)", () => policyOf(owner, (r) => r["reason"] === "kill_switch_active" && r["process"] === "api"), 4);
    expect(policy.map(label).sort()).toEqual(
      [
        "executive.get_capability_status DENY kill_switch_active api",
        "infra.pause DENY kill_switch_active api",
        "tasks.submit_task DENY kill_switch_active api",
        "telegram.notify DENY kill_switch_active api"
      ].sort()
    );
    const denied = await rowsWhen("revisjon (api)", () => auditOf(owner, "tool.denied", (r) => r["process"] === "api" && r["reason"] === "kill_switch_active"), 2);
    expect(denied.map((r) => `${String(r["tool_id"])}.${String(r["action"])}`).sort()).toEqual(["executive.get_capability_status", "telegram.notify"]);
    for (const row of denied) expect(policy.map((p) => p["decision_id"])).toContain(payloadOf(row)["policy_decision_id"]);
  });

  flow.negative("å åpne igjen krever step-up: Watch nektes og endrer ingenting (bremsen står i api og worker), web åpner", async () => {
    const before = await system.rows.controlState("kill_switch");
    expect(before).toHaveLength(1);
    const watchOpen = await act({ tenant: owner, device: watch, grant: watchGrant }, REOPEN);
    expect(watchOpen.status).toBe(403);
    expect(watchOpen.body).toMatchObject({ error: "step_up_required", reason: "step_up_required:channel_watch_not_allowed" });
    expect(await system.rows.controlState("kill_switch"), "tilstanden er uendret").toEqual(before);
    expect(lastToolEnvelope((await chatTurn()).turn), "api er fortsatt bremset").toMatchObject({ success: false, error_category: "kill_switch_active" });

    // Den køede jobben har stått urørt gjennom hele bremse-perioden. Dens to modellsteg legges inn først nå: workeren tar den i neste drain-runde etter gjenåpningen.
    await expectUntouched(queuedTaskId);
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: "Jobb fra køen ferdig (sys-fake)." });
    queuedCallsFrom = system.vendors.model.chatCalls.length;
    const webOpen = await act(ownerActor(), REOPEN);
    expect(webOpen.status).toBe(200);
    expect(webOpen.body).toMatchObject({ ok: true, data: { kill_switch: { active: false, reason: null } } });
    expect(await killSwitchOn(), "bremsen er borte fra databasen").toBe(false);
  });

  flow.step("åpnet igjen: den køede jobben tas og utføres, chat-verktøyet, en ny jobb i workeren og Telegram-svaret virker som før, og nektelsene fra bremsen står urørt", async () => {
    // Den køede jobben (sendt inn mens bremsen ble slått på, og aldri tatt) utføres nå som normalt, med policy- og revisjonsrad fra workeren.
    const queuedRow = await finished(queuedTaskId);
    expect(queuedRow).toMatchObject({ status: "completed", attempts: 1 });
    expect(queuedRow["result"]).toMatchObject({ text: "Jobb fra køen ferdig (sys-fake).", tool_rounds: 1, provider: "gemma_local" });
    const queuedTurn = system.vendors.model.chatCalls.slice(queuedCallsFrom) as ModelCall[];
    expect(queuedTurn).toHaveLength(2);
    expect(lastToolEnvelope(queuedTurn)).toMatchObject({ success: true, trust: "untrusted", source: "executive.get_capability_status" });
    const queuedPolicy = await rowsWhen("policy ALLOW (den køede jobben)", () => policyOf(owner, (r) => r["task_id"] === queuedTaskId), 1);
    expect(queuedPolicy.map(label)).toEqual(["executive.get_capability_status ALLOW class_a_read worker"]);
    const queuedExecuted = await rowsWhen("audit tool.executed (den køede jobben)", () => auditOf(owner, "tool.executed", (r) => r["task_id"] === queuedTaskId), 1);
    expect(queuedExecuted).toHaveLength(1);
    expect(queuedExecuted[0]).toMatchObject({ decision: "ALLOW", process: "worker", session_id: `job:${queuedTaskId}` });
    expect(payloadOf(queuedExecuted[0])["policy_decision_id"]).toBe(queuedPolicy[0]?.["decision_id"]);

    // Bremsen nektet i alt seks ganger: jobben i flukt i worker, og i api to chat-turer (bremsen og step-up-forsøket), én jobb-innsending, infra-pausen og Telegram-svaret.
    const brakeDenials = (): Promise<Row[]> => policyOf(owner, (r) => r["reason"] === "kill_switch_active");
    expect((await rowsWhen("alle nektelser skrevet", brakeDenials, 6)).map(label).sort()).toEqual(
      [
        "executive.get_capability_status DENY kill_switch_active worker",
        "executive.get_capability_status DENY kill_switch_active api",
        "executive.get_capability_status DENY kill_switch_active api",
        "tasks.submit_task DENY kill_switch_active api",
        "infra.pause DENY kill_switch_active api",
        "telegram.notify DENY kill_switch_active api"
      ].sort()
    );
    const chat = await chatTurn();
    expect(chat.res.body).toMatchObject({ reply: ANSWER });
    expect(lastToolEnvelope(chat.turn)).toMatchObject({ success: true });

    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: "Jobb etter åpning ferdig (sys-fake)." });
    const job = await submitJob("reopened");
    expect(job.res.status).toBe(200);
    const row = await finished(job.taskId);
    expect(row["status"]).toBe("completed");
    expect(row["result"]).toMatchObject({ text: "Jobb etter åpning ferdig (sys-fake).", tool_rounds: 1 });
    const jobPolicy = await rowsWhen("policy ALLOW (worker, etter åpning)", () => policyOf(owner, (r) => r["task_id"] === job.taskId), 1);
    expect(jobPolicy.map(label)).toEqual(["executive.get_capability_status ALLOW class_a_read worker"]);

    const repliesBefore = statusReplies().length;
    await telegramCommand("/status");
    await until("status-svar etter åpning", () => (statusReplies().length > repliesBefore ? true : undefined), 20_000, 250);
    expect(statusReplies()).toHaveLength(repliesBefore + 1);
    await rowsWhen("policy ALLOW (telegram, etter åpning)", () => policyOf(owner, (r) => r["tool_id"] === "telegram" && r["decision"] === "ALLOW"), 2);
    expect(await brakeDenials(), "ingen ny nektelse etter åpningen, og de gamle står urørt").toHaveLength(6);
  });

  flow.tenantProbe("tenant b: kan verken stanse eller åpne eierens kill switch, pause infra, starte infra-mutasjoner eller sende jobber inn i eierens tenant, og b sine rader er isolert", async () => {
    const b = bActor();
    // Bremsen er åpen: b kan ikke stanse eierens system, ikke pause infra og ikke starte infra-mutasjoner.
    const stopB = await act(b, STOP, { reason: "sys-po05 b" });
    expect(stopB.status).toBe(403);
    expect(stopB.body).toEqual({ error: "tool_denied", reason: "class_d_missing_approval" });
    const pauseB = await bWeb.post("/infra/pause", { grant_token: bGrant, reason: "sys-po05 b" });
    expect(pauseB.status).toBe(403);
    expect(pauseB.body).toMatchObject({ error: "owner_control_unauthorized" });
    const mutateB = await bWeb.post("/infra/cloud/mutate", {
      grant_token: bGrant,
      provider: "postgres_ops",
      action: "terminate_backend",
      parameters: { pid: 4242, database: "sys_unconfigured", backend_start: "2026-12-17T10:00:00.000Z" },
      idempotency_key: "sys-po05-b-1"
    });
    expect(mutateB.status).toBe(403);
    expect(mutateB.body).toMatchObject({ error: "owner_required", reason: "owner_required" });
    expect(await killSwitchOn(), "b stanset ikke eierens system").toBe(false);
    expect(await infraRows(), "b pauset ikke eierens infra").toEqual([]);

    // En jobb som PÅSTÅR å tilhøre eierens tenant men sendes med b sitt grant, avvises (ingen jobbrad hos noen); b sin egen jobb kjøres i b sin tenant.
    const forged = await submitJob("forged", { actor: b, claim: owner });
    expect(forged.res.status).toBe(400);
    expect(forged.res.body).toMatchObject({ error: "task_rejected" });
    expect(await task(forged.taskId, owner)).toBeUndefined();
    expect(await task(forged.taskId, tenantB)).toBeUndefined();
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: MEMORY_TOOL, arguments: { query: "tilkoblinger" } }] }, { kind: "reply", text: "Jobb for b ferdig (sys-fake)." });
    const ownFrom = system.vendors.model.chatCalls.length;
    // Rommet oppgis ved navn («personal»), som i b sitt grant: jobbidentiteten leser rommet etter art, ikke etter rad-id.
    const own = await submitJob("b-own", { actor: b, tool: "memory.search", memorySpace: "personal" });
    expect(own.res.status).toBe(200);
    const ownRow = await finished(own.taskId, tenantB);
    expect(ownRow["status"]).toBe("completed");
    expect(ownRow["result"]).toMatchObject({ text: "Jobb for b ferdig (sys-fake).", tool_rounds: 1 });
    const ownTurn = system.vendors.model.chatCalls.slice(ownFrom) as ModelCall[];
    expect(ownTurn[0]?.tools, "kontrakten snevrer flaten til det ene verktøyet").toEqual([MEMORY_TOOL]);
    expect(lastToolEnvelope(ownTurn)).toMatchObject({ success: true, source: "memory.search" });
    expect(await task(own.taskId, owner), "eieren ser ikke b sin jobb").toBeUndefined();

    // Selv-bevisstheten (`executive.get_capability_status`) viser eierens opplysninger og er eier-kun: b får verktøyet tilbudt, men kallet nektes i gatewayen, og ingenting utføres.
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: "Jobb for b med eierens verktøy ferdig (sys-fake)." });
    const deniedFrom = system.vendors.model.chatCalls.length;
    const ownerOnly = await submitJob("b-owner-only", { actor: b });
    expect(ownerOnly.res.status).toBe(200);
    const ownerOnlyRow = await finished(ownerOnly.taskId, tenantB);
    expect(ownerOnlyRow["status"]).toBe("completed");
    expect(resultText(ownerOnlyRow), "jobben svarer ærlig at verktøyet ble nektet").toContain("executive.get_capability_status: feilet (owner_only)");
    expect(resultText(ownerOnlyRow)).not.toContain("sys-fake");
    const deniedTurn = system.vendors.model.chatCalls.slice(deniedFrom) as ModelCall[];
    expect(deniedTurn[0]?.tools).toContain(TOOL);
    expect(lastToolEnvelope(deniedTurn)).toMatchObject({ success: false, error_category: "owner_only", trust: "internal", source: "executive.get_capability_status" });
    const deniedAudit = await rowsWhen("b sin owner_only-nektelse", () => auditOf(tenantB, "tool.denied", (r) => r["task_id"] === ownerOnly.taskId), 1);
    expect(deniedAudit).toHaveLength(1);
    expect(deniedAudit[0]).toMatchObject({ decision: "DENY", reason: "owner_only", tool_id: "executive", action: "get_capability_status", process: "worker", person_id: tenantB.personId });
    // Eier-porten står i gatewayen FØR policy-avgjørelsen: ingen policy-rad og ingen utførelse for jobben.
    expect(await policyOf(tenantB, (r) => r["task_id"] === ownerOnly.taskId)).toEqual([]);
    expect(await auditOf(tenantB, "tool.executed", (r) => r["task_id"] === ownerOnly.taskId)).toEqual([]);

    // Bremsen står: b kan ikke åpne den igjen (tilstanden er eierens), og den er global, så den nekter også b sine jobber.
    expect((await act(ownerActor(), STOP, { reason: "sys-po05 eier" })).status).toBe(200);
    const reopenB = await act(b, REOPEN);
    expect(reopenB.status).toBe(403);
    expect(reopenB.body).toEqual({ error: "tool_denied", reason: "class_d_missing_approval" });
    expect((await system.rows.controlState("kill_switch"))[0], "b åpnet ikke eierens kill switch").toMatchObject({ reason: "sys-po05 eier", actor_person_id: owner.personId });
    const braked = await submitJob("b-braked", { actor: b });
    expect(braked.res.status).toBe(400);
    expect(braked.res.body).toMatchObject({ error: "task_rejected", reason: "kill_switch_active" });
    expect((await act(ownerActor(), REOPEN)).status).toBe(200);
    expect(await killSwitchOn()).toBe(false);

    // Radene: b sine egne avgjørelser og jobber finnes (jobben kjørte i worker under b sin tenant), og ingen av eierens (og omvendt).
    const policyB = await rowsWhen("b sine policy-rader", () => policyOf(tenantB), 7);
    expect(policyB.map(label).sort()).toEqual(
      [
        "tasks.submit_task ALLOW class_b_reversible_internal api",
        "tasks.submit_task ALLOW class_b_reversible_internal api",
        "memory.search ALLOW class_a_read worker",
        "infra.pause ALLOW class_b_reversible_internal api",
        "executive.activate_kill_switch DENY class_d_missing_approval api",
        "executive.deactivate_kill_switch DENY class_d_missing_approval api",
        "tasks.submit_task DENY kill_switch_active api"
      ].sort()
    );
    for (const row of policyB) expect(row["person_id"]).toBe(tenantB.personId);
    expect(policyB.find((r) => r["process"] === "worker")).toMatchObject({ task_id: own.taskId, session_id: `job:${own.taskId}` });
    expect((await auditOf(tenantB, "tool.denied")).map((r) => [r["tool_id"], r["action"], r["reason"]])).toEqual(
      expect.arrayContaining([["executive", STOP, "class_d_missing_approval"], ["executive", REOPEN, "class_d_missing_approval"], ["executive", "get_capability_status", "owner_only"]])
    );
    expect((await auditOf(tenantB, "tool.executed")).map((r) => `${String(r["tool_id"])}.${String(r["action"])} ${String(r["process"])}`)).toEqual(["memory.search worker"]);
    expect((await system.rows.audit(owner.tenantId)).some((r) => r["person_id"] === tenantB.personId || r["device_id"] === B_WEB_ID)).toBe(false);
    expect(await policyOf(owner, (r) => r["person_id"] === tenantB.personId)).toEqual([]);
    expect(await auditOf(owner, "tool.denied", (r) => r["reason"] === "class_d_missing_approval"), "eierens revisjonsspor har ingen av b sine avslag").toEqual([]);
    for (const table of ["audit_events", "policy_decisions", "session_grants", "sessions", "devices", "tasks"]) {
      expect((await system.rows.visibleTo(owner.tenantId, table)).some((r) => r["tenant_id"] !== owner.tenantId), `${table} sett som eier`).toBe(false);
      expect((await system.rows.visibleTo(tenantB.tenantId, table)).some((r) => r["tenant_id"] !== tenantB.tenantId), `${table} sett som b`).toBe(false);
    }
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events", "policy_decisions", "session_grants", "sessions", "devices"]));
  });

  flow.step("revisjon og sluttkontroll: policy- og revisjonsradene henger sammen, ingen oppstartsfeil, ingen uventet utgående trafikk og ingen hemmeligheter i prosessloggene", async () => {
    // Hver utførelse peker på en ALLOW-avgjørelse, hver bremse-nektelse i revisjonssporet på en DENY-avgjørelse med samme grunn, og ingen hemmelighet står i radene.
    for (const tenant of [owner, tenantB]) {
      const policy = await policyOf(tenant);
      const audit = await system.rows.audit(tenant.tenantId);
      const byId = new Map(policy.map((p) => [String(p["decision_id"]), p]));
      const executed = audit.filter((r) => r["type"] === "tool.executed");
      expect(executed.length, `${tenant.tenantId}: utførelser å kontrollere`).toBeGreaterThan(0);
      for (const row of executed) {
        expect(byId.get(String(payloadOf(row)["policy_decision_id"])), `${String(row["tool_id"])}.${String(row["action"])} har en policy-avgjørelse`).toMatchObject({ decision: "ALLOW" });
      }
      for (const row of audit.filter((r) => r["type"] === "tool.denied" && r["reason"] === "kill_switch_active")) {
        expect(byId.get(String(payloadOf(row)["policy_decision_id"]))).toMatchObject({ decision: "DENY", reason: "kill_switch_active" });
      }
      const text = JSON.stringify([policy, audit]);
      for (const secret of [TELEGRAM_TOKEN, webGrant, watchGrant, bGrant]) expect(text).not.toContain(secret);
    }
    expect(await killSwitchOn(), "bremsen er åpen ved slutten").toBe(false);
    expect(await infraRows(), "infra-modus er normal ved slutten").toEqual([]);
    // Ingen daglig jobb kjørte ved siden av de ferdigmarkerte (en jobb utenfor listen ville ha lagt igjen en egen rad og støy i policy-radene mens bremsen sto på).
    expect(await unsettledSchedulerRows(system.db.adminPool)).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
