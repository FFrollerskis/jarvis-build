import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  API_SRC_DIR, OwnerDevice, PREFIX_MODULES, REPO_ROOT, System, dailyJobNames, defineFlow, describeRow, extractRouteLiterals, isLoopbackRow, listenersOf, readApiSources, sweepLiterals,
  until, type ApiHandle, type ManagedProcess, type TenantSeed
} from "../../../src/index.ts";
import { ALL_CONTROL_CENTER_IDS } from "../../../../executive/src/control-center/types.ts";
import { platformDbFlags, prepareFullRuntime, type FullRuntime } from "../../support/full-runtime.ts";
import { extractionReply, memoryBlock, modelIdle, textOf } from "../../support/memory-flow.ts";

/**
 * XX-02 (DELBEVIS): `full` boot. Ekte migrering, api og worker som OS-prosesser med profilen `full` (alle flagg i registeret på) mot FakeWorld og embedded Postgres.
 *
 * Bevist: begge prosesser friske (ready, loopback), ingen feillinjer ved oppstart, hver rute kildene beskriver er montert og ingen annen sti svarer, et ekte kall gjennom chat, minne, verktøy,
 * finans, kommunikasjon, organisasjon, egress, kontrollsentrene og kunnskap, workerens vakthund, hjerteslag, kunnskapssynk og jobbkø har kjørt, hver registrerte daglige jobb har kjørt,
 * ingenting forlot FakeWorld, ingen hemmeligheter i logger og arbeidstreet er urørt.
 * IKKE bevist (radtittelen dekker mer): voice- og browser-gatewayen starter ikke her (harnessen kan bare starte api, worker og migrering).
 */
const flow = defineFlow("XX-02");

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "baseline-routes.json");
const SLACK_TEAM = "T0SYSFAKE01";
const SLACK_CHANNEL = "C0SYSFAKE01";
const NOTED = "Notert (sys-fake).";
const ANSWER = "Ferdig (sys-fake).";
const KB_MARK = "sysxx02-kunnskapsmerke";
/** Faktumet må kunne spores til eierens egne ord, ellers settes det i karantene. */
const FACT = "Eieren foretrekker jasminte om morgenen.";

interface Row404 {
  readonly path: string;
  readonly gate?: string;
}

/** Stien slik serveren ser den (`/a/./b` blir `/a/b`). */
const normalized = (path: string): string => new URL(path, "http://sys.invalid").pathname;

/** Utviklerruter (kun `enableDevRoutes`, aldri satt av main): lest fra den innsjekkede baseline-tabellen. */
function devOnlyPaths(): Set<string> {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { routes: Row404[] };
  return new Set(fixture.routes.filter((row) => row.gate === "dev_only").map((row) => normalized(row.path)));
}

/** Rutene `full` MÅ montere, lest fra kildene: literalene i server.ts, eksporterte `*_PATH`-konstanter og alle stiliteraler under de delegerte prefiksene. */
function sourcedRoutes(): Set<string> {
  const files = readApiSources();
  const server = extractRouteLiterals(readFileSync(join(API_SRC_DIR, "server.ts"), "utf8")).map((route) => route.path);
  const constants = files.flatMap((file) => [...file.text.matchAll(/export const [A-Z0-9_]+_PATH(?:\s*:\s*[^=]+)?\s*=\s*"(\/[^"]+)"/g)].map((match) => match[1] as string));
  const prefixes = Object.keys(PREFIX_MODULES);
  const delegated = sweepLiterals(files).filter((literal) => !literal.endsWith("/") && prefixes.some((prefix) => literal.startsWith(prefix)));
  const dev = devOnlyPaths();
  return new Set([...server, ...constants, ...delegated].map(normalized).filter((path) => !dev.has(path)));
}

interface Probe {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly status: number;
  readonly error: string | undefined;
}

/** Sonderer uten identitet. Omdirigeringer følges aldri (OIDC sender nettleseren til IdP-en). */
async function probe(baseUrl: string, method: "GET" | "POST", path: string, body: unknown = {}): Promise<Probe> {
  const res = await fetch(`${baseUrl}${path}`, {
    method, redirect: "manual", signal: AbortSignal.timeout(30_000),
    ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let error: string | undefined;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string") error = parsed.error;
  } catch {
    error = undefined;
  }
  return { method, path, status: res.status, error };
}

const unmounted = (result: Probe): boolean => result.status === 404 && result.error === "not_found";
const show = (result: Probe): string => `${result.method} ${result.path} -> ${result.status}/${result.error ?? "-"}`;
const leaderPid = (proc: ManagedProcess): number => proc.allPids.at(-1) as number;

/** Arbeidstreet: ingen flyt får skrive i repoet. */
const gitStatus = (): string =>
  execFileSync("git", ["--no-optional-locks", "-c", `safe.directory=${REPO_ROOT}`, "-C", REPO_ROOT, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });

/** Klokkeslettet (time) i Oslo, slik de daglige jobbene leser det. */
const osloHour = (): number => Number(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", hour12: false, hour: "2-digit" }).format(new Date()));

/**
 * Q-48: en bedriftstenant uten egne tilkoblinger får ærlige feil fra de tre synkjobbene (aldri eierens legitimasjon). Eierens valg (D-450, D-442/D-443). Bare disse, med nøyaktig disse verdiene, tillates.
 */
function allowQ48(system: System, org: string): void {
  const reason = "Q-48: bedriftstenanten har ingen egne tilkoblinger; synken feiler ærlig og rører aldri eierens nøkler (D-442/D-443, D-450)";
  const denied = "credential_not_bound_to_identity";
  for (const msg of ["support_inbox_sync_tenant_failed", "conversation_graph_sync_tenant_failed"]) system.allowStderr({ msg, match: { tenant_id: org, error: denied }, reason });
  const summaries: Record<string, string> = {
    "support-inbox-sync": `support-inbox-sync: 1 tenant-feil (${org}: ${denied})`,
    "conversation-graph-sync": `conversation-graph-sync: 1 tenant-feil (${org}: ${denied})`,
    "business-events-sync": `business-events-sync: 2 tenant-feil (${org}/gmail: ${denied}; ${org}/calendar: ${denied})`
  };
  for (const [job_name, error] of Object.entries(summaries)) system.allowStderr({ msg: "daily_scheduler_tick_failed", match: { job_name, error }, reason });
}

describe(`${flow.id} full boot: hele systemet med alle flagg på starter, snakker sammen og har kjørt sveipene`, () => {
  let system: System;
  let runtime: FullRuntime;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let web: OwnerDevice;
  let owner: TenantSeed;
  let treeBefore = "";

  /** Kall som faktisk gikk til skyleverandøren (originalvert hos modellfaken). */
  const cloudCalls = (): number => system.world.requests("model").filter((r) => r.originalHost === "api.openai.com").length;

  /** En ny samtale før hvert spørsmål, så forrige tur aldri står i kontekstvinduet. */
  async function fresh(): Promise<void> {
    await modelIdle(system);
    const reset = await web.chat("ny samtale");
    expect(reset.status, reset.text).toBe(200);
    expect(reset.body).toMatchObject({ routed: "fast" });
  }

  beforeAll(async () => {
    treeBefore = gitStatus();
    const platform = platformDbFlags();
    system = await System.create({ label: "xx02", profile: "full", migrateFlags: platform.flags });
    runtime = await prepareFullRuntime(system, { platformPassword: platform.password, kbFiles: { "notat.md": `# Notat\nVindturbinen har fått nytt blad (${KB_MARK}).\n` } });
    owner = system.db.owner;
    api = await system.startApi({ flags: runtime.api });
    worker = await system.startWorker({ flags: runtime.worker });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-xx02-web", kind: "web_browser" });
    await web.authorize({ channel: "web" });
  }, 300_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("begge prosesser er friske: live, health og ready, kun loopback, jobbreléet lytter, og ingen feillinjer ved oppstart", async () => {
    expect(system.profile.name).toBe("full");
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    expect((await probe(api.baseUrl, "GET", "/live")).status).toBe(200);
    for (const path of ["/health", "/ready"]) {
      const res = await fetch(`${api.baseUrl}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.json()).toMatchObject({ status: "ok", service: "jarvis-api", checks: { database: "ok" } });
    }
    for (const proc of [api.proc, worker]) {
      const listeners = listenersOf(leaderPid(proc));
      expect(listeners.filter((row) => !isLoopbackRow(row)).map(describeRow), `${proc.spec.name} lytter utenfor loopback`).toEqual([]);
    }
    expect(listenersOf(leaderPid(worker)).map((row) => row.port), "modellreléet for kodejobber (enforce) lytter på porten det fikk").toContain(runtime.jobRelayPort);
    expect(api.proc.output()).toContain('"msg":"jarvis-api listening"');
    expect(worker.output()).toContain('"msg":"jarvis-worker started"');
    // Eneste linje en frisk oppstart kan vise: vakthundens hjerteslag (15 s) går før første vakthund-tikk (60 s). Se steget for workerens sveip.
    const boot = (await system.startupFailures()).filter((line) => !line.includes("watchdog_heartbeat_selfcheck_failed"));
    expect(boot).toEqual([]);
  }, 120_000);

  flow.negative("rutene: hver rute kildene beskriver er montert, ingen annen sti svarer, og ingen montert rute tar identitet fra kroppen", async () => {
    const expected = sourcedRoutes();
    expect(expected.size, "ruteutledningen må finne mange ruter (ellers er kontrollen tom)").toBeGreaterThan(120);
    const mounted: Probe[] = [];
    const missing: string[] = [];
    for (const path of [...expected].sort()) {
      const results = [await probe(api.baseUrl, "GET", path), await probe(api.baseUrl, "POST", path)];
      if (results.every(unmounted)) missing.push(path);
      mounted.push(...results.filter((result) => !unmounted(result)));
    }
    expect(missing, "ruter kildene beskriver som full ikke monterer").toEqual([]);
    // 503 er bare gyldig for webhooks fra leverandører registeret gir unntak (meta og telnyx krever egen konto); aldri 500/502/429.
    const serverErrors = mounted.filter((result) => result.status >= 500 || result.status === 429);
    expect(serverErrors.map(show).filter((line) => !/^(GET|POST) \/webhooks\/comms\/(meta|telnyx) -> 503\/not_configured$/.test(line))).toEqual([]);

    const stray: string[] = [];
    const others = new Set([...sweepLiterals(readApiSources()).map(normalized), ...devOnlyPaths()].filter((path) => !expected.has(path)));
    // Ukjente stier under hvert delegerte prefiks: et prefiks alene skal aldri svare.
    for (const prefix of Object.keys(PREFIX_MODULES)) others.add(`${prefix}__sys_unknown__`);
    others.add("/__sys_unknown_route__");
    expect(others.size, "negativsonden må ha mange kandidater").toBeGreaterThan(25);
    for (const path of others) {
      for (const method of ["GET", "POST"] as const) {
        const result = await probe(api.baseUrl, method, path);
        if (!unmounted(result)) stray.push(show(result));
      }
    }
    expect(stray, "stier utenfor rutetabellen som svarer").toEqual([]);

    // Hver rute som krever grant avviser identitet i kroppen FØR noe annet (identiteten kommer kun fra grantet).
    const grantRoutes = mounted.filter((result) => result.method === "POST" && result.status === 401 && result.error === "grant_required").map((result) => result.path);
    expect(grantRoutes.length).toBeGreaterThanOrEqual(80);
    const lax: string[] = [];
    for (const path of grantRoutes) {
      const result = await probe(api.baseUrl, "POST", path, { tenant_id: "tenant-attacker", grant_token: "ikke-en-grant" });
      if (result.status !== 400) lax.push(show(result));
    }
    expect(lax, "ruter som ikke avviser tenant_id i kroppen").toEqual([]);
  }, 240_000);

  flow.step("chat og minne: «husk at» lagres med betrodd kilde og hentes fram i en ny samtale", async () => {
    system.vendors.model.setDefault({ kind: "reply", text: NOTED });
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "eier.morgendrikk", content: FACT, keywords: ["jasminte"] }));
    const res = await web.chat("husk at jeg foretrekker jasminte om morgenen");
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ routed: "model" });
    const stored = await until("minneraden", async () => {
      const rows = await system.rows.of("memory_items", owner.tenantId);
      return rows.length > 0 ? rows : undefined;
    }, 30_000, 200);
    expect(stored).toMatchObject([{ tenant_id: owner.tenantId, owner_person_id: owner.personId, content: FACT, status: "active", trust_level: "trusted" }]);
    await fresh();
    system.vendors.model.script({ kind: "reply", text: ANSWER });
    const before = system.vendors.model.chatCalls.length;
    const recall = await web.chat("Hva drikker jeg om morgenen?");
    expect(recall.body).toMatchObject({ reply: ANSWER });
    expect(system.vendors.model.chatCalls.slice(before).some((call) => memoryBlock(call).includes("jasminte"))).toBe(true);
  }, 120_000);

  flow.negative("AI-grensen er håndhevet: uten eierens godkjente vilkår går ingen verktøytur til skyleverandøren, og nektelsen revideres (ingen nettkall ut)", async () => {
    await fresh();
    system.vendors.model.script({ kind: "reply", text: ANSWER });
    const res = await web.chat("Vis åpne pull requests i repoet.");
    expect(res.status, res.text).toBe(200);
    expect(String((res.body as { reply?: string }).reply)).toContain("nektet av AI-egress-regelen");
    expect(cloudCalls()).toBe(0);
    const audits = (await system.rows.audit(owner.tenantId)).filter((row) => row["type"] === "ai_egress.denied");
    expect(audits.length).toBeGreaterThan(0);
  }, 120_000);

  flow.step("eieren godkjenner vilkårene og verifiseringen med de ekte CLI-ene; verktøyturen går til skyleverandøren, GitHub kalles og avgjørelsen revideres", async () => {
    // Plattformregisteret (vilkår) og tenantens verifisering (juridisk og teknisk) er to porter; begge må være godkjent før S2-innhold går til skyen.
    await system.db.runAdminCli({
      entry: "ai-egress-main.ts",
      args: ["registry-set", "--provider", "openai", "--service", "llm", "--verification", "VERIFIED", "--evidence", "doc-sys-xx02", "--owner", "platform_operator",
        "--max-class", "S2", "--enabled", "true", "--reason", "owner_decision", "--confirm", "openai/llm"]
    });
    await system.db.runAdminCli({ entry: "connections-main.ts", args: ["provider-seed", "--tenant", owner.tenantId, "--providers", "openai", "--confirm", owner.tenantId] });
    const listed = await system.db.runAdminCli({ entry: "connections-main.ts", args: ["provider-list", "--tenant", owner.tenantId, "--provider", "openai"] });
    const ids = [...new Set(listed.match(/pver_[0-9A-Za-z]{26}/g) ?? [])];
    expect(ids, listed).toHaveLength(2);
    for (const id of ids) {
      await system.db.runAdminCli({ entry: "connections-main.ts", args: ["provider-set", "--tenant", owner.tenantId, "--verification", id, "--to", "waived", "--evidence", "doc-sys-xx02", "--confirm", id] });
    }
    await fresh();
    const github = system.world.requests("github").length;
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: "github__list_pull_requests" }] }, { kind: "reply", text: ANSWER });
    const res = await web.chat("Vis åpne pull requests i repoet.");
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ reply: ANSWER });
    expect(cloudCalls()).toBeGreaterThan(0);
    expect(system.world.requests("github").length).toBeGreaterThan(github);
    // `policy_decisions` skrives etter svaret: vent til avgjørelsen står der.
    await until("policy_decisions ALLOW github.list_pull_requests", async () => {
      const rows = await system.rows.policyDecisions(owner.tenantId);
      return rows.some((row) => String(row["action"]).includes("pull_request") && row["decision"] === "ALLOW") ? rows : undefined;
    }, 20_000, 200);
  }, 120_000);

  flow.step("finans: intensjon, forhåndsvisning, bekreftelse med step-up, nøyaktig én PaymentIntent hos leverandøren og eiervarsel", async () => {
    const act = (action: string, parameters: Record<string, unknown>) => web.post("/finance/actions", { grant_token: web.grantToken, action, parameters });
    const created = await act("create_payment_intent", {
      idempotency_key: "sys-xx02-pay", purpose: "sys-xx02", amount_ore: 12_500, currency: "NOK", vendor_name: "Syntetisk mottaker", account_code: "6540", provider: "stripe"
    });
    expect(created.status, created.text).toBe(200);
    const id = (created.body as { data: { payment_intent_id: string } }).data.payment_intent_id;
    const preview = await act("preview", { tool: "finance.submit_payment_intent", payment_intent_id: id });
    expect(preview.body).toMatchObject({ ok: true, data: { allowed: true } });
    const requested = await act("request", { tool: "finance.submit_payment_intent", payment_intent_id: id });
    expect(requested.status, requested.text).toBe(200);
    const confirmationId = (requested.body as { data: { confirmation_id: string } }).data.confirmation_id;
    const sent = system.vendors.telegram.sent.length;
    const decided = await web.post("/confirmations", { grant_token: web.grantToken, action: "decide", parameters: { confirmation_id: confirmationId, decision: "approve" } });
    expect(decided.body).toMatchObject({ ok: true, data: { executed: true } });
    expect(system.vendors.stripe.intentPosts.map((post) => post.idempotencyKey)).toEqual([`stripe-submit:${id}`]);
    expect(system.vendors.telegram.sent.slice(sent).map((message) => message.chatId)).toContain(runtime.telegramChatId);
  }, 120_000);

  flow.step("kommunikasjon: kontoen autoriseres med step-up og meldingen går til Slack-faken én gang", async () => {
    const act = (action: string, parameters: Record<string, unknown>, idempotencyKey?: string) =>
      web.post("/comms/action", { grant_token: web.grantToken, action, parameters, ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }) });
    const authorized = await act("authorize_account", { channel: "slack", account_ref: SLACK_TEAM, provider: "slack" });
    expect(authorized.status, authorized.text).toBe(200);
    const message = { channel: "slack", account_ref: SLACK_TEAM, recipient: SLACK_CHANNEL, purpose: "transactional", purpose_basis: "existing_customer_relationship", text: "Møtet er flyttet (sys-xx02)." };
    const sent = await act("send", message, "sys-xx02-slack");
    expect(sent.status, sent.text).toBe(200);
    expect(system.vendors.slack.posted.map((posted) => posted.channel)).toEqual([SLACK_CHANNEL]);
  }, 90_000);

  flow.step("organisasjon og egress: eieren bytter til bedriftstenanten med nytt grant, og AI-grensen svarer", async () => {
    const list = await web.get("/me/memberships", { authorization: `Bearer ${web.grantToken}` });
    expect(list.status, list.text).toBe(200);
    expect(list.text).toContain(runtime.orgTenantId);
    const orgSeed: TenantSeed = { tenantId: runtime.orgTenantId, personId: owner.personId, memorySpaceId: "business", name: runtime.orgTenantId };
    const inOrg = OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: orgSeed, deviceId: "dev-xx02-org", key: web.key });
    const ticket = await system.db.issueEnrollmentTicket({ tenantId: runtime.orgTenantId, personId: owner.personId, deviceId: "dev-xx02-org", kind: "web_browser" });
    const registered = await inOrg.registerWithTicket(ticket);
    expect(registered.status, registered.text).toBe(200);
    const switched = await web.post("/session/switch-org", { grant_token: web.grantToken, target_tenant_id: runtime.orgTenantId });
    expect(switched.status, switched.text).toBe(200);
    const grant = (switched.body as { grant: { grant_token: string; tenant_id: string } }).grant;
    system.db.secrets.addCanary("grant:xx02-org", grant.grant_token);
    expect(grant.tenant_id).toBe(runtime.orgTenantId);
    const chat = await inOrg.chat("status", { grant: grant.grant_token });
    expect(chat.status, chat.text).toBe(200);
    expect((await system.rows.messages(runtime.orgTenantId)).map((row) => row["role"])).toEqual(["user", "assistant"]);

    const egress = await web.post("/owner/ai-egress", { grant_token: web.grantToken, action: "status" });
    expect(egress.status, egress.text).toBe(200);
  }, 120_000);

  flow.step("kontrollsentrene: hvert senter i koden gir en rapport (inkludert evolusjonssenteret)", async () => {
    const failed: string[] = [];
    for (const center of ALL_CONTROL_CENTER_IDS) {
      const res = await web.post("/control/center", { grant_token: web.grantToken, center });
      if (res.status !== 200) failed.push(`${center}: ${res.status} ${res.text.slice(0, 200)}`);
    }
    expect(failed).toEqual([]);
    expect((await web.post("/control/centers", { grant_token: web.grantToken })).status).toBe(200);
  }, 120_000);

  flow.step("workerens sveip og jobbkø: vakthunden tikker og pinger monitoren, kunnskapsmappen synkes, og en jobb kjøres ferdig", async () => {
    // Hjerteslagets første sjekk (15 s) går før første vakthund-tikk og logger derfor «selfcheck_failed» en gang: vist her før den tillates til slutt.
    await until("hjerteslagets selvsjekk", async () => (worker.output().includes("watchdog_heartbeat_selfcheck_failed") ? true : undefined), 40_000, 500);
    const pings = (name: string): number => system.world.requests("sys-heartbeat").filter((r) => r.path === `/sys-heartbeat/${name}`).length;
    await worker.shiftTime(30_000);
    await until("vakthundens hjerteslag", async () => {
      await worker.fireIntervals(25_000);
      return pings("watchdog") > 0 ? true : undefined;
    }, 60_000, 2_000);
    expect(pings("uptime"), "api-ets hjerteslag har gått").toBeGreaterThan(0);
    const documents = await until("kunnskapssynken", async () => {
      const rows = await system.rows.of("knowledge_documents", owner.tenantId);
      return rows.length > 0 ? rows : undefined;
    }, 60_000, 500);
    expect(documents.map((row) => [row["source_instance_id"], row["trust_level"]])).toEqual([["notater", "untrusted"]]);
    await worker.shiftTime(-30_000);

    const taskId = "task-sys-xx02";
    const submitted = await web.post("/tasks/submit", {
      grant_token: web.grantToken,
      contract: {
        task_id: taskId, owner_person_id: owner.personId, tenant_id: owner.tenantId, goal: "Sjekk tilkoblingene", acceptance_criteria: ["jobben leverer et svar"],
        input: { data: { prompt: "Sjekk hvilke tilkoblinger du har og oppsummer kort.", purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false, tools: true }, trust_level: "internal", provenance: `owner_route:${taskId}` },
        allowed_tools: ["executive.get_capability_status"], allowed_memory_spaces: [owner.memorySpaceId], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 300,
        retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 6
      }
    });
    expect(submitted.status, submitted.text).toBe(200);
    const task = await until("jobben ferdig", async () => {
      const row = (await system.rows.of("tasks", owner.tenantId, { column: "task_id", value: taskId }))[0];
      return row !== undefined && ["completed", "failed", "cancelled"].includes(String(row["status"])) ? row : undefined;
    }, 60_000, 250);
    expect(task["status"], JSON.stringify(task["last_error"])).toBe("completed");
  }, 180_000);

  flow.step("kunnskap fra samtalen: modellen søker og finner det workeren synket", async () => {
    await fresh();
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: "knowledge__search", arguments: { query: "vindturbinen" } }] }, { kind: "reply", text: ANSWER });
    const before = system.vendors.model.chatCalls.length;
    const res = await web.chat("Hva står det om vindturbinen i dokumentene mine?");
    expect(res.body).toMatchObject({ reply: ANSWER });
    expect(system.vendors.model.chatCalls.slice(before).map((call) => textOf(call)).join("\n")).toContain(KB_MARK);
  }, 120_000);

  flow.step("api-ets daglige jobber har alle kjørt minst én gang (tidsforskyvning til kvelden); kun Q-48-feilene", async () => {
    const offset = Math.max(0, 23 - osloHour()) * 3_600_000;
    await api.proc.shiftTime(offset);
    await api.proc.fireIntervals(60_000);
    // Radar-sveipet finnes kun med eksterne kilder (registeret: JARVIS_RADAR_SOURCES har unntak).
    const expected = dailyJobNames().filter((name) => name !== "evolution-radar-sweep");
    const rows = await until("alle daglige jobber", async () => {
      const found = (await system.db.adminPool.query("SELECT job_name, completed_at, last_error FROM scheduler_state ORDER BY job_name")).rows as Array<{ job_name: string; completed_at: Date | null; last_error: string | null }>;
      const byName = new Map(found.map((row) => [row.job_name, row]));
      return expected.every((name) => byName.get(name)?.completed_at != null || byName.get(name)?.last_error != null) ? found : undefined;
    }, 90_000, 500);
    await api.proc.shiftTime(-offset);
    expect([...new Set(rows.map((row) => row.job_name))].sort()).toEqual(expected);
    expect(rows.filter((row) => row.last_error !== null).map((row) => row.job_name).sort()).toEqual(["business-events-sync", "conversation-graph-sync", "support-inbox-sync"]);
  }, 150_000);

  flow.step("til slutt: ingen uventet utgående trafikk, ingen hemmeligheter i logger, bare forventede feillinjer og urørt arbeidstre", async () => {
    await modelIdle(system);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    expect(gitStatus()).toBe(treeBefore);
    const lines = await system.startupFailures();
    // Hver tillatt linje er vist først (ellers ville en tillatelse kunne skjule en tom detektor): sondene uten identitet mot webhookene, hjerteslagets første sjekk, den forventede AI-egress-nektelsen og Q-48.
    const denied = "[jarvis] ai_egress.denied surface=model_gateway provider=openai service=llm class=S2 reason=provider_terms_not_approved";
    for (const message of ["finance_webhook_refused", "comms_webhook_rejected", "product_usage_webhook_rejected", "watchdog_heartbeat_selfcheck_failed", "support_inbox_sync_tenant_failed", "d431_cloud_tools_failed_fallback_local", denied]) {
      expect(lines.filter((line) => line.includes(message)).length, message).toBeGreaterThan(0);
    }
    const probeReason = "rutesonden uten identitet mot webhooken: fast avslag (ingen signatur/nøkkel), aldri innhold";
    for (const provider of ["neonomics", "stripe", "vipps", "wallester"]) system.allowStderr({ msg: "finance_webhook_refused", match: { provider }, reason: probeReason });
    for (const provider of ["slack", "twilio"]) system.allowStderr({ msg: "comms_webhook_rejected", match: { provider, reason: "missing_header" }, reason: probeReason });
    system.allowStderr({ msg: "product_usage_webhook_rejected", match: { reason: "missing_signature_header" }, reason: probeReason });
    system.allowStderr({ msg: "watchdog_heartbeat_selfcheck_failed", match: { silent_ticks: 1 }, reason: "hjerteslaget sjekker 15 s etter oppstart, før vakthundens første tikk (60 s)" });
    const egressReason = "forventet: verktøyturen før eierens godkjenning av vilkårene nektes (negativ test over) og faller tilbake lokalt";
    system.allowStderr({ msg: denied, wholeLine: true, reason: egressReason });
    system.allowStderr({ msg: "d431_cloud_tools_failed_fallback_local", match: { kind: "not_configured" }, reason: egressReason });
    allowQ48(system, runtime.orgTenantId);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 60_000);
});
