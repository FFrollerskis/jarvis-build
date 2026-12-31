import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, PREFIX_MODULES, System, dailyJobNames, defineFlow, describeRow, isLoopbackRow, listenersOf, readApiSources, sweepLiterals, until, type ApiHandle, type ManagedProcess, type TenantSeed
} from "../../../src/index.ts";
import { ALL_CONTROL_CENTER_IDS } from "../../../../executive/src/control-center/types.ts";
import { EGRESS_DENIED_LINE, allowProbeRefusals, allowQ48, approveCloudAi, devOnlyPaths, firstKnowledgeSync, gitStatus, normalized, runDailyJobs, sourcedRoutes } from "../../support/full-flow.ts";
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

const SLACK_TEAM = "T0SYSFAKE01";
const SLACK_CHANNEL = "C0SYSFAKE01";
const NOTED = "Notert (sys-fake).";
const ANSWER = "Ferdig (sys-fake).";
const KB_MARK = "sysxx02-kunnskapsmerke";
/** Faktumet må kunne spores til eierens egne ord, ellers settes det i karantene. */
const FACT = "Eieren foretrekker jasminte om morgenen.";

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
    expect(await system.startupFailures()).toEqual([]);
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
    await firstKnowledgeSync(system, worker, "notat.md");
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
    await approveCloudAi(system, [owner.tenantId], "doc-sys-xx02");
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
    const pings = (name: string): number => system.world.requests("sys-heartbeat").filter((r) => r.path === `/sys-heartbeat/${name}`).length;
    await worker.shiftTime(30_000);
    await until("vakthundens hjerteslag", async () => {
      await worker.fireIntervals(25_000);
      return pings("watchdog") > 0 ? true : undefined;
    }, 60_000, 2_000);
    // Hjerteslagets første sjekk (15 s) går før første vakthund-tikk: i oppstartsvinduet logges ingen feil (og pingen kom først etter tikket).
    expect(worker.output()).not.toContain("watchdog_heartbeat_selfcheck_failed");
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
    // Radar-sveipet finnes kun med eksterne kilder (registeret: JARVIS_RADAR_SOURCES har unntak).
    const expected = dailyJobNames().filter((name) => name !== "evolution-radar-sweep");
    const rows = await runDailyJobs(system, api, runtime);
    expect([...new Set(rows.map((row) => row.job_name))].sort()).toEqual(expected);
    expect(rows.filter((row) => row.last_error !== null).map((row) => row.job_name).sort()).toEqual(["business-events-sync", "conversation-graph-sync", "support-inbox-sync"]);
  }, 150_000);

  flow.step("erfaringsregisteret (flagget PÅ i full): projektoren har fanget eierens jobb uten feilede eller ugyldige rader, og eieren ser den uten rå innhold", async () => {
    const rows = await until("erfaringen fra jobben", async () => {
      const found = await system.rows.of("ci_experiences", owner.tenantId);
      return found.some((row) => row["source_ref"] === "task-sys-xx02") ? found : undefined;
    }, 30_000, 250);
    const reports = api.proc.allOutput().split("\n").filter((line) => line.includes('"msg":"ci_experience_projection"')).map((line) => JSON.parse(line.trim()) as Record<string, number>);
    expect(reports.length, "projektoren har rapportert minst én runde").toBeGreaterThan(0);
    expect(reports.filter((report) => report["failed"] !== 0 || report["invalid"] !== 0)).toEqual([]);
    const listed = await web.post("/owner/experience-ledger", { grant_token: web.grantToken, action: "list" });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.text).toContain('"task_outcome"');
    const stored = `${JSON.stringify(rows)}\n${listed.text}`;
    for (const raw of ["Sjekk tilkoblingene", "Møtet er flyttet", "Syntetisk mottaker", "jasminte"]) expect(stored, raw).not.toContain(raw);
  }, 90_000);

  flow.step("til slutt: ingen uventet utgående trafikk, ingen hemmeligheter i logger, bare forventede feillinjer og urørt arbeidstre", async () => {
    await modelIdle(system);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    expect(gitStatus()).toBe(treeBefore);
    const lines = await system.startupFailures();
    // Hver tillatt linje er vist først (ellers ville en tillatelse kunne skjule en tom detektor): sondene uten identitet mot webhookene, den forventede AI-egress-nektelsen og Q-48.
    for (const message of ["finance_webhook_refused", "comms_webhook_rejected", "product_usage_webhook_rejected", "support_inbox_sync_tenant_failed", "d431_cloud_tools_failed_fallback_local", EGRESS_DENIED_LINE.msg]) {
      expect(lines.filter((line) => line.includes(message)).length, message).toBeGreaterThan(0);
    }
    allowProbeRefusals(system);
    const egressReason = "forventet: verktøyturen før eierens godkjenning av vilkårene nektes (negativ test over) og faller tilbake lokalt";
    system.allowStderr({ ...EGRESS_DENIED_LINE, reason: egressReason });
    system.allowStderr({ msg: "d431_cloud_tools_failed_fallback_local", match: { kind: "egress_denied", reason: "provider_terms_not_approved" }, reason: egressReason });
    allowQ48(system, runtime.orgTenantId);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 60_000);
});
