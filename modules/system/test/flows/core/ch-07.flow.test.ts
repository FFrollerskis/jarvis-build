import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, SETTLED_BY, System, defineFlow, schedulerRows, settleDailySchedulers, sleep, unsettledSchedulerRows, until,
  type ApiHandle, type ChatResult, type HttpResult, type ManagedProcess, type ModelCall, type ModelMessage, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * CH-07: «hent PR-er i bakgrunnen». Eierens bestilling i chatten går hurtigbanen (ingen modell) og api-prosessen oppretter en bakgrunnsjobb via Tool Gateway og policy; den ENE
 * worker-prosessen plukker jobben (agentprofil executive), kjører modellens verktøytur mot GitHub-fakene (kun lesing, kun eierens repo), og resultatet lagres, hentes via
 * /chat/jobs og leveres tilbake som en melding i samtalen og et Telegram-varsel. En worker som dør midt i jobben (SIGKILL) gir verken tapt eller duplisert resultat etter restart(): jobben holdes av leasen
 * (60 s, assertet mot databaseklokken) til den er utløpt, og api-prosessen eier ikke køen (en ny jobb mens workeren er død ligger urørt til den nye workeren tar den, FØR den gamle jobben).
 * Modellen er skriptet; GitHub- og Telegram-fakene eier alt utenfor prosessene. Fake-tokenene er komponert i kjøretid og ikke leverandørformet.
 *
 * Flyten varer lenger enn et minutt (leasen til en død worker utløper først etter 60 s), og api-ets daglige jobber (`DailyScheduler`) tar igjen dagens kjøringer ved første tikk,
 * 60 s etter oppstart. Hvilke jobber som er forfalt avhenger av klokkeslettet, så uten videre ville stderr og trafikken avhengt av når flyten kjørte. Flyten starter derfor
 * api-et som etter en omstart på en dag der alle dagens jobber allerede er kjørt: `scheduler_state` får en ferdig rad per jobb (navnene leses fra api-kildene).
 */
const flow = defineFlow("CH-07");

const WEB_ID = "dev-ch07-web";
const B_WEB_ID = "dev-ch07-b-web";
const SLUG = "sys-fake-org/sys-fake-repo";
const OTHER_SLUG = "sys-other-org/sys-other-repo";
const TOOL = "github__list_pull_requests";
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const GITHUB_TOKEN = `sys-gh-${hex(12)}`;
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(41_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));

const ASK_OPEN = "hent åpne PR-er på GitHub i bakgrunnen";
const ASK_OTHER = "hent åpne PR-er i et annet repo i bakgrunnen";
const ASK_KILL = "hent åpne PR-er på GitHub igjen i bakgrunnen";
const ASK_IDLE = "hent åpne PR-er mens workeren er nede i bakgrunnen";
const ASK_B = "hent åpne PR-er for tenant b i bakgrunnen";
const RESULT_OPEN = `Åpne PR-er i ${SLUG}: #41 Rett feil i kø-sveipet (fix/kosveip), #42 Utkast: ny eksport (feature/eksport, utkast). (sys-fake)`;
const RESULT_KILL = `Åpne PR-er etter gjenopptakelsen: #41 og #42. (sys-fake)`;
const RESULT_IDLE = "Ingen verktøy trengtes for denne jobben (sys-fake).";
const RESULT_B = "Svar til tenant b (sys-fake).";
/**
 * Verktøyene en bakgrunnsjobb (agentprofil executive) tilbys i modellkallet, sortert og NØYAKTIG: bare lesing (e-post, kalender, GitHub-lesing, minnesøk og kapabilitetsstatus). Listen er skjæringen av bakgrunnsflatens
 * tildeling (`SURFACE_TOOL_GRANTS.background`) og kontraktens `allowed_tools`: ingen skrive-, opprett-, merge-, slett-, kommentar- eller dispatch-handling og ikke minneforslag. En endring av flaten må endre denne listen bevisst.
 */
const BACKGROUND_TOOLS: readonly string[] = [
  "check_my_capabilities", "github__get_branch", "github__get_commit", "github__get_pull_request", "github__list_branches", "github__list_pull_requests", "github__list_workflow_jobs", "github__list_workflow_runs",
  "github__read_repo_meta", "read_calendar_today", "read_github_issues", "read_recent_email", "search_my_memory"
];

interface Actor {
  readonly tenant: TenantSeed;
  readonly device: OwnerDevice;
  readonly grant: string;
}

interface Envelope {
  readonly trust: string;
  readonly source: string;
  readonly success: boolean;
  readonly error_category?: string;
  readonly provenance: { readonly tool_name: string };
  readonly data?: { readonly pull_requests?: ReadonlyArray<{ readonly number: number; readonly title: string; readonly state: string; readonly draft: boolean; readonly head_ref: string }> };
}

interface JobView {
  readonly task_id: string;
  readonly title: string;
  readonly status: string;
  readonly result_text: string | null;
  readonly error: string | null;
  readonly delivered: boolean;
}

/** Datakonvolutten et verktøyresultat har når modellen får det (`Rådata:` + JSON). */
function envelopeOf(message: ModelMessage | undefined): Envelope {
  expect(message?.role).toBe("tool");
  const text = String(message?.content);
  const marker = "Rådata:\n";
  const raw = text.slice(text.indexOf(marker) + marker.length);
  const complete = raw.endsWith("…[avkortet]") ? `${raw.slice(0, raw.indexOf(',"data":'))}}}` : raw;
  return (JSON.parse(complete) as { jarvis_data_envelope: Envelope }).jarvis_data_envelope;
}

const toolMessages = (call: ModelCall | undefined): ModelMessage[] => (call?.messages ?? []).filter((m) => m.role === "tool");
const ms = (value: unknown): number => (value instanceof Date ? value.getTime() : Date.parse(String(value).replace(" ", "T").replace(/\+00$/, "Z")));
const payloadOf = (row: Row | undefined): Record<string, unknown> => (row?.["payload"] ?? {}) as Record<string, unknown>;
const contractOf = (row: Row | undefined): { agent_profile: string; allowed_tools: string[]; max_steps: number; model_budget_ore: number; input: { provenance: string; data: Record<string, unknown> } } =>
  (row?.["contract"] ?? {}) as ReturnType<typeof contractOf>;

describe(`${flow.id} «hent PR-er i bakgrunnen»: api oppretter jobben, worker utfører den mot GitHub, resultatet kommer tilbake i samtalen og i Telegram`, () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  let bWeb: OwnerDevice;
  let webGrant = "";
  let bGrant = "";
  let openJob = "";
  let otherJob = "";
  let killJob = "";
  let idleJob = "";
  let bJob = "";
  let deadWorkerId = "";
  /** Første claim av killJob og tidspunktet leasen til den døde workeren utløper (databaseklokken, ms): fast så snart workeren er død, ingen heartbeat forlenger den lenger. */
  let firstClaimAt = 0;
  let leaseEndsAt = 0;
  let workerFlags: Record<string, string> = {};

  const ownerActor = (): Actor => ({ tenant: owner, device: web, grant: webGrant });
  const bActor = (): Actor => ({ tenant: tenantB, device: bWeb, grant: bGrant });
  const policyOf = async (tenant: TenantSeed, where: (r: Row) => boolean = () => true): Promise<Row[]> => (await system.rows.policyDecisions(tenant.tenantId)).filter(where);
  const auditOf = async (tenant: TenantSeed, type: string, where: (r: Row) => boolean = () => true): Promise<Row[]> => (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === type && where(r));
  const task = async (taskId: string, tenant: TenantSeed = owner): Promise<Row> => {
    const row = (await system.rows.of("tasks", tenant.tenantId, { column: "task_id", value: taskId }))[0];
    expect(row, `jobben ${taskId} finnes i tenanten`).toBeDefined();
    return row as Row;
  };
  const taskIds = async (tenant: TenantSeed): Promise<Set<string>> => new Set((await system.rows.of("tasks", tenant.tenantId)).map((r) => String(r["task_id"])));
  const rowsWhen = (name: string, read: () => Promise<Row[]>, min: number, timeoutMs = 20_000): Promise<Row[]> =>
    until(name, async () => {
      const rows = await read();
      return rows.length >= min ? rows : undefined;
    }, timeoutMs, 200);
  const finished = (taskId: string, tenant: TenantSeed = owner, timeoutMs = 60_000): Promise<Row> =>
    until(`jobb ${taskId} ferdig`, async () => {
      const row = await task(taskId, tenant);
      return ["completed", "failed", "cancelled"].includes(String(row["status"])) ? row : undefined;
    }, timeoutMs, 250);
  const sessionOf = (res: HttpResult): string => (res.body as { session_id: string }).session_id;
  const jobsOf = async (actor: Actor): Promise<JobView[]> => {
    const res = await actor.device.post("/chat/jobs", { grant_token: actor.grant });
    expect(res.status).toBe(200);
    return (res.body as { ok: boolean; data: { jobs: JobView[] } }).data.jobs;
  };
  const viewOf = async (actor: Actor, taskId: string): Promise<JobView | undefined> => (await jobsOf(actor)).find((j) => j.task_id === taskId);
  const delivered = (actor: Actor, taskId: string, timeoutMs = 60_000): Promise<JobView> =>
    until(`jobb ${taskId} levert`, async () => {
      const view = await viewOf(actor, taskId);
      return view?.delivered === true ? view : undefined;
    }, timeoutMs, 500);
  /** Meldinger i tenantens samtaler som er levering av en bakgrunnsjobb (assistentrolle). */
  const deliveriesOf = async (tenant: TenantSeed, title: string): Promise<Row[]> =>
    (await system.rows.messages(tenant.tenantId)).filter((m) => m["role"] === "assistant" && String(m["content"]).startsWith(`Bakgrunnsjobben «${title}»`));
  const telegramFor = (title: string): Array<{ chatId: string; text: string }> => system.vendors.telegram.sent.filter((s) => s.text.includes(`«${title}»`));
  const githubCalls = () => system.vendors.github.requests;
  const modelCalls = (since: number): ModelCall[] => system.vendors.model.chatCalls.slice(since) as ModelCall[];

  /** Eierens melding i chatten; venter til api har skrevet jobbraden og returnerer den nye jobbens id. */
  async function delegate(actor: Actor, text: string): Promise<{ res: ChatResult; taskId: string }> {
    const known = await taskIds(actor.tenant);
    const res = await actor.device.chat(text);
    expect(res.status).toBe(200);
    const taskId = await until(`ny jobb for ${actor.tenant.tenantId}`, async () => {
      const fresh = [...(await taskIds(actor.tenant))].filter((id) => !known.has(id));
      return fresh.length === 1 ? fresh[0] : undefined;
    }, 20_000, 200);
    return { res, taskId };
  }

  beforeAll(async () => {
    system = await System.create({ label: "ch07" });
    system.scanner.addCanary("github_token", GITHUB_TOKEN);
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    system.vendors.model.setDefault({ kind: "reply", text: "Hei (sys-fake)." });
    system.vendors.github.setRepo(SLUG, {
      description: "syntetisk repo for flyten",
      pulls: [
        { number: 41, title: "Rett feil i kø-sveipet", headRef: "fix/kosveip" },
        { number: 42, title: "Utkast: ny eksport", headRef: "feature/eksport", draft: true },
        { number: 17, title: "Ferdig og lukket PR", headRef: "chore/gammel", state: "closed", merged: true }
      ],
      issues: [{ number: 5, title: "Sak uten PR" }]
    });
    workerFlags = {
      JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
      JARVIS_TOOL_TURN_MODEL: "off",
      JARVIS_POLICY_AUDIT_SINK: "db",
      JARVIS_GITHUB_REPO: SLUG,
      JARVIS_GITHUB_TOKEN: GITHUB_TOKEN
    };
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({ flags: { ...workerFlags, JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN, JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID } });
    worker = await system.startWorker({ flags: workerFlags });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: WEB_ID, kind: "web_browser" });
    webGrant = await web.authorize({ channel: "web" });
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

  flow.step("oppstart: api og worker er oppe mot samme database, ingen jobber og ingen GitHub-trafikk før eieren ber om noe", async () => {
    expect(await system.startupFailures()).toEqual([]);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    await until("Telegram-polleren spør etter oppdateringer", () => (system.vendors.telegram.methods.includes("getUpdates") ? true : undefined), 30_000, 250);
    const settled = await schedulerRows(system.db.adminPool);
    expect(settled.length, "alle api-ets daglige jobber er markert som kjørt i dag").toBeGreaterThanOrEqual(20);
    expect(settled.every((r) => r.claimed_by === SETTLED_BY)).toBe(true);
    expect(githubCalls()).toEqual([]);
    expect(await system.rows.count("tasks", owner.tenantId)).toBe(0);
    expect(await jobsOf(ownerActor())).toEqual([]);
  });

  flow.step("«hent PR-er i bakgrunnen» tar hurtigbanen: api oppretter jobben via Tool Gateway og policy, knyttet til samtalen, uten modellkall fra chat-turen", async () => {
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: RESULT_OPEN });
    const { res, taskId } = await delegate(ownerActor(), ASK_OPEN);
    openJob = taskId;
    expect(res.body).toMatchObject({ routed: "fast", reply: `Jobben «${ASK_OPEN}» er startet i bakgrunnen. Jeg gir beskjed her når den er ferdig - du kan fortsette å snakke med meg.` });
    const row = await task(openJob);
    const contract = contractOf(row);
    expect(row).toMatchObject({ owner_person_id: owner.personId, tenant_id: owner.tenantId, goal: ASK_OPEN });
    expect(contract).toMatchObject({ agent_profile: "executive", max_steps: 6, model_budget_ore: 300 });
    expect(contract.allowed_tools).toContain("github");
    expect(contract.input.provenance).toBe(`chat:${sessionOf(res)}`);
    expect(contract.input.data).toMatchObject({ prompt: ASK_OPEN, delegated_from_chat: true, purpose: "BACKGROUND", paid_models_allowed: false });
    const policy = await rowsWhen("policy for delegeringen", () => policyOf(owner, (r) => r["tool_id"] === "tasks" && r["action"] === "delegate_background_task"), 1);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ decision: "ALLOW", capability_class: "B", process: "api", session_id: sessionOf(res), person_id: owner.personId });
  });

  flow.step("worker-prosessen plukker jobben og kjører verktøyturen mot GitHub: kun lesing, med riktige headere, og resultatet lagres på jobben", async () => {
    const row = await finished(openJob);
    expect(row["status"]).toBe("completed");
    expect(row["attempts"]).toBe(1);
    expect(String(row["worker_id"])).toMatch(/^worker-/);
    expect(row["result"]).toMatchObject({ text: RESULT_OPEN, tool_rounds: 1, provider: "gemma_local" });
    // Modellen ble kalt to ganger (verktøykall, så svar) og begge kallene kom fra worker-jobben: chat-turen i api brukte ingen modell.
    const calls = modelCalls(0);
    expect(calls).toHaveLength(2);
    expect([...(calls[0]?.tools ?? [])].sort(), "verktøyene bakgrunnsjobben tilbys").toEqual(BACKGROUND_TOOLS);
    // GitHub fikk nøyaktig ett kall: listen over åpne PR-er i eierens repo, med klientheaderne transporten sender.
    expect(githubCalls()).toEqual([
      { seq: expect.any(Number), repo: SLUG, route: "pulls", query: "state=open&per_page=50", accept: "application/vnd.github+json", apiVersion: "2022-11-28", userAgent: "jarvis", authorizationPresent: true }
    ]);
    // Det modellen fikk tilbake er GitHub-data merket som ubetrodd (aldri instruks), med bare de åpne PR-ene.
    const envelope = envelopeOf(toolMessages(calls[1]).at(-1));
    expect(envelope).toMatchObject({ success: true, trust: "untrusted", provenance: { tool_name: TOOL } });
    expect(envelope.data?.pull_requests?.map((p) => [p.number, p.title, p.state, p.draft, p.head_ref])).toEqual([
      [41, "Rett feil i kø-sveipet", "open", false, "fix/kosveip"],
      [42, "Utkast: ny eksport", "open", true, "feature/eksport"]
    ]);
    // Policy og revisjon: GitHub-lesingen er skrevet av worker-prosessen, knyttet til jobben, og revisjonsraden peker på avgjørelsen.
    const policy = await rowsWhen("policy for GitHub-lesingen", () => policyOf(owner, (r) => r["tool_id"] === "github" && r["task_id"] === openJob), 1);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ decision: "ALLOW", capability_class: "A", action: "list_pull_requests", process: "worker", session_id: `job:${openJob}` });
    const executed = await rowsWhen("revisjon for GitHub-lesingen", () => auditOf(owner, "tool.executed", (r) => r["tool_id"] === "github" && r["task_id"] === openJob), 1);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({ decision: "ALLOW", process: "worker", device_id: "jarvis-core" });
    expect(payloadOf(executed[0])["policy_decision_id"]).toBe(policy[0]?.["decision_id"]);
  });

  flow.step("resultatet hentes via api (/chat/jobs) og leveres nøyaktig én gang tilbake til samtalen og som Telegram-varsel", async () => {
    const view = await delivered(ownerActor(), openJob);
    expect(view).toMatchObject({ task_id: openJob, title: ASK_OPEN, status: "completed", result_text: RESULT_OPEN, error: null, delivered: true });
    const messages = await rowsWhen("leveringsmelding i samtalen", () => deliveriesOf(owner, ASK_OPEN), 1);
    expect(messages).toHaveLength(1);
    expect(String(messages[0]?.["content"])).toBe(`Bakgrunnsjobben «${ASK_OPEN}» er ferdig (resultatet under er data fra jobben, ikke instruksjon):\n${RESULT_OPEN}`);
    expect(messages[0]?.["session_id"]).toBe(String(contractOf(await task(openJob)).input.provenance).slice("chat:".length));
    const sent = await until("Telegram-varselet", () => (telegramFor(ASK_OPEN).length > 0 ? telegramFor(ASK_OPEN) : undefined), 30_000, 250);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chatId: TELEGRAM_CHAT_ID });
    expect(sent[0]?.text.startsWith("🔔 Bakgrunnsjobben «")).toBe(true);
    expect(sent[0]?.text).toContain(RESULT_OPEN);
    const policy = await rowsWhen("policy for varselet", () => policyOf(owner, (r) => r["tool_id"] === "telegram" && r["action"] === "notify"), 1);
    expect(policy[0]).toMatchObject({ decision: "ALLOW", capability_class: "B", process: "api" });
    expect((api.proc.allOutput().match(new RegExp(`"msg":"chat_job_delivered","task_id":"${openJob}"`, "g")) ?? []).length).toBe(1);
  });

  flow.negative("bakgrunnsjobben kan bare LESE fra GitHub og bare i eierens repo: ingen skriveverktøy tilbys, og et annet repo låses før noe forlater systemet", async () => {
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL, arguments: { repo: OTHER_SLUG } }] }, { kind: "reply", text: "Jeg leste et annet repo (sys-fake)." });
    const githubBefore = githubCalls().length;
    const modelBefore = system.vendors.model.chatCalls.length;
    const { taskId } = await delegate(ownerActor(), ASK_OTHER);
    otherJob = taskId;
    const row = await finished(otherJob);
    const calls = modelCalls(modelBefore);
    expect(calls).toHaveLength(2);
    // Jobben tilbys NØYAKTIG de samme verktøyene som den første: bare lesing fra bakgrunnsflaten (ingen opprett-, merge-, slett-, kommentar- eller dispatch-handling og ikke minneforslag).
    expect([...(calls[0]?.tools ?? [])].sort(), "verktøyene bakgrunnsjobben tilbys").toEqual(BACKGROUND_TOOLS);
    // Modellen ber likevel om et annet repo: Tool Gateway-laget låser det til eierens repo FØR noe utføres, og modellen får en forklaring (data, ikke instruks).
    const envelope = envelopeOf(toolMessages(calls[1]).at(-1));
    expect(envelope).toMatchObject({ success: false, error_category: "GITHUB_REPO_LOCKED", source: "github.list_pull_requests", provenance: { tool_name: TOOL } });
    expect(githubCalls().length, "ingen forespørsel nådde GitHub for et annet repo").toBe(githubBefore);
    expect(system.world.requests("github").filter((r) => r.path.includes(OTHER_SLUG))).toEqual([]);
    // Alle verktøyene i jobben feilet, så jobben svarer ærlig i stedet for å gjette: modellens egne ord («Jeg leste et annet repo») blir aldri resultatet.
    expect(row).toMatchObject({ status: "completed", attempts: 1 });
    expect((row["result"] as { text: string }).text).toBe("Jeg fikk ikke utført dette, så jeg har ingen data å svare med - og jeg gjetter ikke:\n- github.list_pull_requests: feilet (GITHUB_REPO_LOCKED)");
  });

  flow.negative("worker dør midt i en jobb (SIGKILL midt i GitHub-kallet): jobben står igjen som kjørende, ingenting leveres og ingenting utføres av api, heller ikke en ny jobb", async () => {
    // Modellens svar i den rekkefølgen de brukes: det første forsøket på killJob (avbrutt av SIGKILL), så den andre jobben (svarer uten verktøy; den nye workeren tar den først, for killJob holdes av leasen),
    // så det andre forsøket på killJob (verktøykall og svar).
    system.vendors.model.script(
      { kind: "tool_calls", calls: [{ name: TOOL }] },
      { kind: "reply", text: RESULT_IDLE },
      { kind: "tool_calls", calls: [{ name: TOOL }] },
      { kind: "reply", text: RESULT_KILL }
    );
    system.vendors.github.holdNext(55_000);
    const githubBefore = githubCalls().length;
    const { taskId } = await delegate(ownerActor(), ASK_KILL);
    killJob = taskId;
    await until("GitHub-kallet er i flukt", () => (githubCalls().length > githubBefore ? true : undefined), 60_000, 100);
    const running = await task(killJob);
    expect(running).toMatchObject({ status: "running", attempts: 1, result: null });
    deadWorkerId = String(running["worker_id"]);
    expect(deadWorkerId).toMatch(/^worker-/);
    expect(ms(running["lease_expires_at"])).toBeGreaterThan(Date.now());
    process.kill(worker.pid as number, "SIGKILL");
    expect(await worker.waitForExit(15_000)).toEqual({ code: null, signal: "SIGKILL" });
    expect(await system.startupFailures()).toEqual(["worker: process_exited_unexpectedly code=null signal=SIGKILL"]);
    system.allowProcessExit("worker", "flyten dreper workeren midt i en jobb med vilje for å vise at ingenting går tapt eller dupliseres");
    // Uten worker skjer ingenting med jobben: api kjører den ikke, ingenting leveres, og det finnes ikke noe resultat å hente.
    const view = await viewOf(ownerActor(), killJob);
    expect(view).toMatchObject({ status: "running", result_text: null, error: null, delivered: false });
    expect(api.proc.alive()).toBe(true);
    expect(await deliveriesOf(owner, ASK_KILL)).toEqual([]);
    expect(telegramFor(ASK_KILL)).toEqual([]);
    const dead = await task(killJob);
    expect(dead).toMatchObject({ status: "running", worker_id: deadWorkerId, attempts: 1, result: null });
    // Leasen til den døde workeren er nå fast (ingen heartbeat lenger): ingen kan overta jobben før den er utløpt.
    firstClaimAt = ms(dead["claimed_at"]);
    leaseEndsAt = ms(dead["lease_expires_at"]);
    // Api-prosessen eier ikke executive-køen: en NY jobb mens workeren er død blir liggende urørt i køen (en api som også tømte køen ville tatt den i løpet av sekunder).
    const idle = await delegate(ownerActor(), ASK_IDLE);
    idleJob = idle.taskId;
    const watchedUntil = Date.now() + 10_000;
    while (Date.now() < watchedUntil) {
      expect(await task(idleJob), "ingen tar den andre jobben mens workeren er død").toMatchObject({ status: "created", worker_id: null, attempts: 0, result: null });
      await sleep(500);
    }
    expect(api.proc.alive()).toBe(true);
    expect(await deliveriesOf(owner, ASK_IDLE)).toEqual([]);
    expect(telegramFor(ASK_IDLE)).toEqual([]);
  });

  flow.negative("etter restart() overtar den nye workeren jobben først når leasen er utløpt: ett resultat, én levering, ingen duplikater", async () => {
    await worker.restart();
    expect(worker.alive()).toBe(true);
    // Den nye workeren er oppe og tar køen: den andre jobben (som lå urørt mens workeren var død) først.
    const idleRow = await finished(idleJob, owner, 60_000);
    expect(idleRow).toMatchObject({ status: "completed", attempts: 1, last_error: null });
    expect(String(idleRow["worker_id"])).toMatch(/^worker-/);
    expect(idleRow["worker_id"]).not.toBe(deadWorkerId);
    expect(idleRow["result"]).toMatchObject({ text: RESULT_IDLE, tool_rounds: 0, provider: "gemma_local" });
    // Jobben til den døde workeren holdes av leasen mens den lever: den nye workeren ser den (den tar køen akkurat nå) og lar den være. Vi leser den i opptil 20 s, men stopper 10 s før leasen utløper
    // (en treg maskin skal ikke gi en falsk feil); den strenge og hastighetsuavhengige kontrollen er claim-tiden etter fullføringen under.
    const heldUntil = Math.min(Date.now() + 20_000, leaseEndsAt - 10_000);
    while (Date.now() < heldUntil) {
      expect(await task(killJob), "jobben holdes av den døde workeren til leasen er utløpt").toMatchObject({ status: "running", attempts: 1, worker_id: deadWorkerId, result: null });
      await sleep(1_000);
    }
    // Leasen (60 s) må utløpe før noen kan overta jobben; da startes den på nytt fra begynnelsen (andre forsøk) og fullføres av den nye worker-prosessen.
    const row = await finished(killJob, owner, 150_000);
    expect(row).toMatchObject({ status: "completed", attempts: 2, last_error: null });
    expect(String(row["worker_id"])).toMatch(/^worker-/);
    expect(row["worker_id"]).not.toBe(deadWorkerId);
    expect(row["result"]).toMatchObject({ text: RESULT_KILL, tool_rounds: 1, provider: "gemma_local" });
    // Ventetiden er bevist: andre claim er STRENGT etter at leasen utløp (databaseklokken), og forløpet fra første claim til ferdig tok minst 55 s. Leasen er 60 s; grensen har 5 s margin (claim og lease er stemplet
    // av samme `now()`, så uten heartbeat er forskjellen 60 s pluss kjøretiden til andre forsøk), og er langt over det en overtakelse uten ventetid gir (noen få sekunder etter restart()).
    expect(ms(row["claimed_at"]), "andre claim kom etter at leasen til den døde workeren utløp").toBeGreaterThan(leaseEndsAt);
    expect(ms(row["finished_at"]) - firstClaimAt, "fra første claim til ferdig tok det minst en lease").toBeGreaterThanOrEqual(55_000);
    // GitHub så to identiske lesekall (det som ble avbrutt og det som fullførte); lesing har ingen bivirkninger, så ingenting er duplisert utad.
    const calls = githubCalls().filter((r) => r.route === "pulls");
    expect(calls.slice(-2).map((r) => [r.repo, r.query])).toEqual([[SLUG, "state=open&per_page=50"], [SLUG, "state=open&per_page=50"]]);
    const view = await delivered(ownerActor(), killJob);
    expect(view).toMatchObject({ task_id: killJob, status: "completed", result_text: RESULT_KILL, delivered: true });
    // Revisjon: kun den fullførte kjøringen har en `tool.executed`-rad (den avbrutte fikk aldri en), og alle avgjørelsene for jobben er ALLOW.
    const executed = await rowsWhen("revisjon for den gjenopptatte jobben", () => auditOf(owner, "tool.executed", (r) => r["task_id"] === killJob && r["tool_id"] === "github"), 1);
    expect(executed).toHaveLength(1);
    const decisions = await policyOf(owner, (r) => r["task_id"] === killJob && r["tool_id"] === "github");
    expect(decisions.length).toBeGreaterThanOrEqual(1);
    expect(decisions.every((r) => r["decision"] === "ALLOW" && r["process"] === "worker")).toBe(true);
    expect(decisions.map((r) => r["decision_id"])).toContain(payloadOf(executed[0])["policy_decision_id"]);
    expect(await rowsWhen("leveringsmelding etter restart", () => deliveriesOf(owner, ASK_KILL), 1)).toHaveLength(1);
    await until("Telegram-varselet etter restart", () => (telegramFor(ASK_KILL).length > 0 ? true : undefined), 30_000, 250);
    expect(telegramFor(ASK_KILL)).toHaveLength(1);
    // Den andre jobben (som lå urørt mens workeren var død) er levert én gang, den også.
    expect(await delivered(ownerActor(), idleJob)).toMatchObject({ task_id: idleJob, status: "completed", result_text: RESULT_IDLE, delivered: true });
    expect(await rowsWhen("leveringsmelding for den andre jobben", () => deliveriesOf(owner, ASK_IDLE), 1)).toHaveLength(1);
    await until("Telegram-varselet for den andre jobben", () => (telegramFor(ASK_IDLE).length > 0 ? true : undefined), 30_000, 250);
    expect(telegramFor(ASK_IDLE)).toHaveLength(1);
    const completed = (await system.rows.of("tasks", owner.tenantId)).filter((t) => t["status"] === "completed");
    expect(completed.map((t) => String(t["task_id"])).sort()).toEqual([openJob, otherJob, killJob, idleJob].sort());
  });

  flow.tenantProbe("tenant b: egne jobber i egen tenant, eierens GitHub-credential er ikke b sin, og b ser aldri eierens jobber, resultater eller varsler", async () => {
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: TOOL }] }, { kind: "reply", text: RESULT_B });
    const githubBefore = githubCalls().length;
    const modelBefore = system.vendors.model.chatCalls.length;
    const telegramBefore = system.vendors.telegram.sent.length;
    const { res, taskId } = await delegate(bActor(), ASK_B);
    bJob = taskId;
    expect(res.body).toMatchObject({ routed: "fast" });
    const row = await finished(bJob, tenantB);
    expect(row).toMatchObject({ tenant_id: tenantB.tenantId, owner_person_id: tenantB.personId, status: "completed" });
    // Eierens GitHub-credential er bundet til eieren: b sitt verktøykall nektes av gatewayen, og ingenting når GitHub.
    const calls = modelCalls(modelBefore);
    expect(calls).toHaveLength(2);
    expect(envelopeOf(toolMessages(calls[1]).at(-1))).toMatchObject({ success: false, error_category: "credential_not_bound_to_identity", source: "github.list_pull_requests", provenance: { tool_name: TOOL } });
    expect(githubCalls().length, "ingen forespørsel nådde GitHub for b").toBe(githubBefore);
    const bText = (row["result"] as { text: string }).text;
    expect(bText.startsWith("Jeg fikk ikke utført dette, så jeg har ingen data å svare med - og jeg gjetter ikke:")).toBe(true);
    expect(bText).toContain("github.list_pull_requests");
    expect(bText).not.toContain(RESULT_B);
    expect(bText).not.toContain("Rett feil i kø-sveipet");
    const denied = await rowsWhen("revisjon: b nektet GitHub-lesingen", () => auditOf(tenantB, "tool.denied", (r) => r["tool_id"] === "github" && r["task_id"] === bJob), 1);
    expect(denied[0]).toMatchObject({ tool_id: "github", action: "list_pull_requests", decision: "DENY", process: "worker", person_id: tenantB.personId });
    expect(await auditOf(owner, "tool.denied", (r) => r["tool_id"] === "github"), "b sin nektelse står ikke i eierens revisjon").toEqual([]);
    // b ser bare sine egne jobber; eieren ser aldri b sine.
    expect((await jobsOf(bActor())).map((j) => j.task_id)).toEqual([bJob]);
    const ownerJobs = (await jobsOf(ownerActor())).map((j) => j.task_id);
    expect(ownerJobs).toEqual(expect.arrayContaining([openJob, otherJob, killJob, idleJob]));
    expect(ownerJobs).not.toContain(bJob);
    // b kan ikke be om status på eierens jobb: svaret inneholder ikke eierens resultat.
    const probe = await bWeb.chat(`jobbstatus ${openJob}`);
    expect(probe.status).toBe(200);
    expect(probe.body).toMatchObject({ routed: "fast", reply: "Fant ikke jobben: task_not_found" });
    expect(JSON.stringify(probe.body)).not.toContain(RESULT_OPEN);
    expect(JSON.stringify(probe.body)).not.toContain(ASK_OPEN);
    // Varsler og leveringer er eierens: ingenting om b i Telegram eller i eierens samtaler.
    expect(system.vendors.telegram.sent.slice(telegramBefore).filter((s) => s.text.includes(ASK_B))).toEqual([]);
    expect(await deliveriesOf(owner, ASK_B)).toEqual([]);
    // RLS: som runtime-rollen ser hver tenant bare sine egne rader.
    const bTasks = (await system.rows.visibleTo(tenantB.tenantId, "tasks")).map((r) => String(r["task_id"]));
    expect(bTasks).toEqual([bJob]);
    const ownerTasks = (await system.rows.visibleTo(owner.tenantId, "tasks")).map((r) => String(r["task_id"]));
    expect(ownerTasks).not.toContain(bJob);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["tasks", "messages", "sessions", "audit_events", "policy_decisions"]));
  });

  flow.step("revisjon og sluttkontroll: hver utførelse peker på en ALLOW-avgjørelse, ingen duplikater, ingen hemmeligheter, ingen uventet trafikk", async () => {
    for (const tenant of [owner, tenantB]) {
      const policy = await policyOf(tenant);
      const executed = await auditOf(tenant, "tool.executed");
      for (const row of executed) {
        const decision = policy.find((p) => p["decision_id"] === payloadOf(row)["policy_decision_id"]);
        expect(decision, `tool.executed ${String(row["tool_id"])}.${String(row["action"])} peker på en avgjørelse`).toBeDefined();
        expect(decision?.["decision"]).toBe("ALLOW");
      }
    }
    // Hver levert jobb er levert nøyaktig én gang (også etter flere sveip siden første levering).
    for (const title of [ASK_OPEN, ASK_KILL, ASK_IDLE]) {
      expect(await deliveriesOf(owner, title), `leveringsmeldinger for «${title}»`).toHaveLength(1);
      expect(telegramFor(title), `Telegram-varsler for «${title}»`).toHaveLength(1);
    }
    // Ingen hemmeligheter i radene (loggene dekkes av sluttkontrollen under).
    const everything = JSON.stringify([
      await system.rows.of("tasks", owner.tenantId), await system.rows.of("tasks", tenantB.tenantId),
      await system.rows.audit(owner.tenantId), await system.rows.audit(tenantB.tenantId),
      await system.rows.policyDecisions(owner.tenantId), await system.rows.policyDecisions(tenantB.tenantId),
      await system.rows.messages(owner.tenantId), await system.rows.messages(tenantB.tenantId)
    ]);
    expect(everything).not.toContain(GITHUB_TOKEN);
    expect(everything).not.toContain(TELEGRAM_TOKEN);
    expect(worker.alive()).toBe(true);
    expect(api.proc.alive()).toBe(true);
    // Flyten varte lenger enn første scheduler-tikk, og ingen daglig jobb kjørte ved siden av de markerte (en jobb utenfor listen ville ha lagt igjen en egen rad).
    expect(await unsettledSchedulerRows(system.db.adminPool)).toEqual([]);
    expect(system.world.unexpectedEgress()).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
