import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, readTrace, until, type ApiHandle, type Row, type TenantSeed } from "../../../src/index.ts";

/**
 * CH-01: enroll enhet -> challenge -> /session/authorize -> /chat «status» -> rask bane (ingen modell) -> svar + revisjon/trace.
 * Ekte api-prosess (main.ts, baseline) mot embedded Postgres; enheten har et ekte Ed25519-nøkkelpar og innrulleres via den ekte billett-CLI-en
 * og /devices/register. Ingen identitet sendes i kroppen: kun grantet. Kryss-tenant: en andre tenant med egen enhet.
 */
const flow = defineFlow("CH-01");

const DEVICE_A = "dev-ch01-a";
const DEVICE_B = "dev-ch01-b";

const typesOf = (rows: readonly Row[]): string[] => rows.map((r) => String(r["type"]));

/** `wanted` forekommer i `actual` i denne rekkefølgen (andre hendelser kan ligge imellom). */
function isSubsequence(wanted: readonly string[], actual: readonly string[]): boolean {
  let at = 0;
  for (const item of actual) if (item === wanted[at]) at += 1;
  return at === wanted.length;
}

describe(`${flow.id} enroll, authorize og /chat «status» (rask bane)`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let sessionA = "";

  beforeAll(async () => {
    system = await System.create({ label: "ch01" });
    api = await system.startApi();
    owner = system.db.owner;
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: DEVICE_A });
    tenantB = await system.db.addTenant("b");
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: DEVICE_B });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("enrollering: billett fra den ekte CLI-en og /devices/register gir en registrert enhet med revisjonsspor", async () => {
    const audit = await system.rows.audit(owner.tenantId);
    const registered = audit.filter((r) => r["type"] === "device.registered");
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, device_id: DEVICE_A });
    const enrolled = audit.find((r) => r["type"] === "device.enrolled");
    expect(enrolled).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, device_id: DEVICE_A, decision: "ALLOW" });
    // Enheten har ikke fått noen sesjon eller grant ennå: registrering alene gir ingen tilgang.
    expect(typesOf(audit)).not.toContain("session.created");
    expect(typesOf(audit)).not.toContain("session_grant.issued");
  });

  flow.step("challenge, signert svar og /session/authorize gir et grant og en sesjon bundet til enhet, person og tenant", async () => {
    const grant = await deviceA.authorize();
    expect(typeof grant).toBe("string");
    expect(grant.length).toBeGreaterThan(20);
    const audit = await system.rows.audit(owner.tenantId);
    const created = audit.find((r) => r["type"] === "session.created");
    const issued = audit.find((r) => r["type"] === "session_grant.issued");
    for (const row of [created, issued]) {
      expect(row).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, device_id: DEVICE_A });
      expect(String(row?.["session_id"])).toMatch(/^sess-/);
    }
    expect(issued).toMatchObject({ decision: "ALLOW" });
    expect(created?.["session_id"]).toBe(issued?.["session_id"]);
    sessionA = String(created?.["session_id"]);
  });

  flow.step("/chat «status» tar rask bane: svar uten modell, med revisjon (policy-styrt verktøykall), meldinger og trace", async () => {
    const res = await deviceA.chat("status");
    expect(res.status).toBe(200);
    const body = res.body as { reply?: string; routed?: string; session_id?: string };
    expect(body.routed).toBe("fast");
    expect(body.session_id).toBe(sessionA);
    expect(body.reply).toMatch(/^Status:/);
    expect((body.reply ?? "").length).toBeGreaterThan(40);

    // Ingen modell: hverken FakeWorld-modellen eller noen annen leverandør fikk et kall.
    expect(system.vendors.model.callCount).toBe(0);
    expect(system.world.requests()).toEqual([]);

    // Rask bane hopper over modellen, ALDRI over policy: verktøykallet er et revidert, tillatt klasse A-kall for denne sesjonen/enheten.
    const audit = await system.rows.audit(owner.tenantId);
    const chatAudit = audit.filter((r) => r["session_id"] === sessionA);
    expect(isSubsequence(["identity.resolved", "message.saved", "tool.executed", "message.saved"], typesOf(chatAudit))).toBe(true);
    const tool = audit.find((r) => r["type"] === "tool.executed");
    expect(tool).toMatchObject({ tool_id: "executive", action: "get_self_diagnosis", capability_class: "A", decision: "ALLOW", tenant_id: owner.tenantId, person_id: owner.personId, device_id: DEVICE_A, session_id: sessionA });
    for (const row of audit) expect(row["tenant_id"]).toBe(owner.tenantId);

    // Samtalen er lagret med tenant/sesjon: brukerens ord og Jarvis' svar.
    const messages = await system.rows.messages(owner.tenantId);
    expect(messages.map((m) => m["role"])).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({ content: "status", session_id: sessionA, tenant_id: owner.tenantId });
    expect(messages[1]).toMatchObject({ content: body.reply, session_id: sessionA, tenant_id: owner.tenantId });

    // Trace: rask bane uten LLM, og ingen modellkall i sporet.
    const fast = await until("trace_fast_route", () => readTrace(api.traceFile).find((r) => r["kind"] === "fast_route"), 10_000, 100);
    expect(fast).toMatchObject({ name: "system_status", tenant_id: owner.tenantId, session_id: sessionA, metadata: { llm_used: false } });
    expect(readTrace(api.traceFile).filter((r) => r["kind"] === "model_call")).toEqual([]);

    // Ingen kostnad (ingen modell) og, med revisjonskilden AV i baseline, ingen policy-journal.
    expect(await system.rows.cost(owner.tenantId)).toEqual([]);
    expect(await system.rows.policyDecisions(owner.tenantId)).toEqual([]);
  });

  flow.step("SSE: samme rask bane over text/event-stream (token + done, routed=fast, samme sesjon)", async () => {
    const res = await deviceA.chat("status", { sse: true });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain("text/event-stream");
    const names = res.events.map((e) => e.event);
    expect(names.at(-1)).toBe("done");
    expect(names).toContain("token");
    expect(names).not.toContain("error");
    expect(res.events.at(-1)?.data).toMatchObject({ routed: "fast", session_id: sessionA });
    expect(system.vendors.model.callCount).toBe(0);
  });

  flow.negative("uten grant, med ugyldig og med tuklet grant avvises før samtalemotoren (ingenting lagres, ingen trace)", async () => {
    const messagesBefore = (await system.rows.messages(owner.tenantId)).length;
    const traceBefore = readTrace(api.traceFile).length;
    const grant = deviceA.grantToken ?? "";
    const none = await deviceA.chat("status", { grant: null });
    expect(none.status).toBe(401);
    expect((none.body as { error?: string }).error).toBe("grant_required");
    const garbage = await deviceA.chat("status", { grant: "ikke-et-grant" });
    expect(garbage.status).toBe(403);
    expect(garbage.body).toMatchObject({ error: "identity_denied", reason: "grant_not_found" });
    const tampered = await deviceA.chat("status", { grant: `${grant.slice(0, -4)}AAAA` });
    expect(tampered.status).toBe(403);
    expect(tampered.body).toMatchObject({ error: "identity_denied" });
    expect((await system.rows.messages(owner.tenantId)).length).toBe(messagesBefore);
    expect(readTrace(api.traceFile).length).toBe(traceBefore);
  });

  flow.negative("identitet i kroppen avvises (tenant_id, person_id, device_id, session_id): kun grantet bærer identitet", async () => {
    const messagesBefore = (await system.rows.messages(owner.tenantId)).length;
    for (const [field, value] of [["tenant_id", tenantB.tenantId], ["person_id", tenantB.personId], ["device_id", DEVICE_B], ["session_id", sessionA]] as const) {
      const res = await deviceA.post("/chat", { message: "status", grant_token: deviceA.grantToken, [field]: value });
      expect(res.status, field).toBe(400);
      expect((res.body as { error?: string }).error).toBe("identity_field_forbidden");
    }
    expect((await system.rows.messages(owner.tenantId)).length).toBe(messagesBefore);
  });

  flow.negative("en uregistrert enhet, en etterligner (samme id, annen nøkkel) og en annen tenants enhet får ikke grant", async () => {
    const grantsBefore = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "session_grant.issued").length;
    const stranger = OwnerDevice.unenrolled({ baseUrl: api.baseUrl, tenant: owner, deviceId: "dev-ch01-never-enrolled" });
    const unknown = await stranger.tryAuthorizeAs(owner);
    expect(unknown.ok).toBe(false);
    const impostor = OwnerDevice.impostorOf(deviceA);
    const forged = await impostor.tryAuthorizeAs(owner);
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.status).toBe(403);
    // Tenant A sin ekte enhet kan ikke be om grant for tenant B (og omvendt): enheten tilhører én tenant.
    const aAsB = await deviceA.tryAuthorizeAs(tenantB);
    expect(aAsB.ok).toBe(false);
    if (!aAsB.ok) expect(aAsB.status).toBe(403);
    const bAsA = await deviceB.tryAuthorizeAs(owner);
    expect(bAsA.ok).toBe(false);
    if (!bAsA.ok) expect(bAsA.status).toBe(403);
    const grantsAfter = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "session_grant.issued").length;
    expect(grantsAfter).toBe(grantsBefore);
    expect((await system.rows.audit(tenantB.tenantId)).filter((r) => r["type"] === "session_grant.issued")).toEqual([]);
  });

  flow.tenantProbe("tenant B med egen enhet: egne rader, aldri tenant A sine (API-sporet og runtime-rollen under RLS)", async () => {
    await deviceB.authorize();
    const res = await deviceB.chat("status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ routed: "fast" });
    const sessionB = (res.body as { session_id: string }).session_id;
    expect(sessionB).not.toBe(sessionA);

    // API-sporet: B sin kjøring skrev bare B-rader, merket med B sin person/enhet/sesjon.
    const auditB = await system.rows.audit(tenantB.tenantId);
    expect(auditB.length).toBeGreaterThanOrEqual(8);
    for (const row of auditB) {
      expect(row["tenant_id"]).toBe(tenantB.tenantId);
      expect(row["person_id"]).toBe(tenantB.personId);
      if (row["device_id"] !== null) expect(row["device_id"]).toBe(DEVICE_B);
      if (row["session_id"] !== null) expect(row["session_id"]).toBe(sessionB);
    }
    const auditA = await system.rows.audit(owner.tenantId);
    expect(auditA.some((r) => r["session_id"] === sessionB || r["device_id"] === DEVICE_B)).toBe(false);
    expect((await system.rows.messages(tenantB.tenantId)).map((m) => m["session_id"])).toEqual([sessionB, sessionB]);

    // Databasen: som runtime-rollen (NOSUPERUSER, NOBYPASSRLS) ser hver tenant KUN egne rader, og uten tenant-kontekst ser rollen ingenting (fail-closed).
    const visibleAsB = await system.rows.visibleTo(tenantB.tenantId, "audit_events");
    expect(visibleAsB.length).toBe(auditB.length);
    expect(visibleAsB.every((r) => r["tenant_id"] === tenantB.tenantId)).toBe(true);
    const visibleAsA = await system.rows.visibleTo(owner.tenantId, "audit_events");
    expect(visibleAsA.length).toBe(auditA.length);
    expect(visibleAsA.every((r) => r["tenant_id"] === owner.tenantId)).toBe(true);
    const noContext = await system.db.runtimePool().query("SELECT count(*)::int AS n FROM audit_events");
    expect((noContext.rows[0] as { n: number }).n).toBe(0);

    // Samme kontroll over ALLE tabeller med tenant_id og RLS (ikke bare chat-tabellene).
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    console.log(`CH-01 isolasjon: ${report.checked.length} RLS-tabeller kontrollert, ${report.populated.length} med data, ${report.proven.length} bevist (begge tenantene ser egne rader), ${report.blind.length} blinde, ${report.withoutRls.length} uten RLS, ${report.noAccess.length} uten lesetilgang`);
    expect(report.violations).toEqual([]);
    // Bare tabeller der BEGGE tenantene har egne rader er bevist; flyten påstår å isolere chat-tabellene, så de MÅ stå i `proven`.
    for (const table of ["audit_events", "messages"]) {
      expect(report.checked).toContain(table);
      expect(report.populated).toContain(table);
      expect(report.proven, `${table} er bevist i begge retninger`).toContain(table);
    }
    expect(report.checked.length).toBeGreaterThanOrEqual(100);
  });

  flow.negative("en signert utfordring er engangs: samme bevis to ganger mot /session/authorize gir grant første gang og avvises andre gang (replay)", async () => {
    const tenant = await system.db.addTenant("replay");
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId: "dev-ch01-replay" });
    const { first, second } = await device.replayChallenge();
    expect(first.status).toBe(200);
    expect(first.text).toContain("grant_token");
    expect(second.status).toBe(403);
    expect(second.body).toMatchObject({ ok: false, reason: "device_proof_invalid" });
    expect(second.text).not.toContain("grant_token");
    const issued = (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === "session_grant.issued");
    expect(issued).toHaveLength(1);
    // Grantet fra første svar er en bærer-hemmelighet som alle andre: meldt som kanari, så det aldri kan stå i en prosesslogg uten at sluttkontrollen feller det.
    const grantToken = ((first.body as { grant?: { grant_token?: unknown } } | undefined)?.grant ?? {}).grant_token;
    expect(typeof grantToken).toBe("string");
    expect(system.scanner.scanText("/x/logs/api.log", `lekket ${String(grantToken)}`).map((finding) => finding.rule)).toContain("canary:grant:dev-ch01-replay:1");
  });

  flow.negative("fjernet medlemskap: et eksisterende grant fryser ikke tilgangen, neste /chat nektes (identiteten slås opp på nytt per forespørsel)", async () => {
    const tenant = await system.db.addTenant("revoked");
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId: "dev-ch01-revoked" });
    await device.authorize();
    expect((await device.chat("status")).status).toBe(200);
    const messagesBefore = (await system.rows.messages(tenant.tenantId)).length;
    await system.db.revokeMembership(tenant);
    const after = await device.chat("status");
    expect(after.status).toBe(403);
    expect(after.body).toMatchObject({ error: "identity_denied", reason: "unknown_membership" });
    expect((await system.rows.messages(tenant.tenantId)).length).toBe(messagesBefore);
    // De andre tenantene er upåvirket av at en annen tenants medlemskap ble fjernet.
    expect((await deviceA.chat("status")).status).toBe(200);
  });

  flow.negative("databasen faller bort (rollen mister LOGIN og tilkoblingene avsluttes): /ready og /health blir 503, /live forblir 200, og alt er tilbake etterpå; feilen står i loggen og tillates eksplisitt", async () => {
    const status = async (path: string): Promise<number> => (await fetch(`${api.baseUrl}${path}`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.status).catch(() => -1));
    expect(await status("/ready")).toBe(200);
    await system.db.adminPool.query(`ALTER ROLE ${system.db.runtimeUser} NOLOGIN`);
    let during: { ready: number; health: number; live: number };
    try {
      await system.db.adminPool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [system.db.runtimeUser]);
      await until("ready_503_under_utfall", async () => ((await status("/ready")) === 503 ? true : undefined), 20_000, 250);
      during = { ready: await status("/ready"), health: await status("/health"), live: await status("/live") };
    } finally {
      await system.db.adminPool.query(`ALTER ROLE ${system.db.runtimeUser} LOGIN`);
    }
    expect(during).toEqual({ ready: 503, health: 503, live: 200 });
    await until("ready_200_igjen", async () => ((await status("/ready")) === 200 ? true : undefined), 30_000, 250);
    const again = await deviceA.chat("status");
    expect(again.status).toBe(200);
    // Utfallet står i loggen (poolens `_error`-linje og beredskapssondens egen), og flyten tillater dem uttrykkelig: alt annet i stderr er fortsatt en feil.
    const failures = await until("pg_pool_idle_client_error_i_logg", async () => {
      const lines = await system.startupFailures();
      return lines.some((line) => line.includes("pg_pool_idle_client_error")) ? lines : undefined;
    }, 15_000, 250);
    expect(failures.every((line) => line.includes("pg_pool_idle_client_error") || line.includes("readiness_check_failed")), failures.join("\n")).toBe(true);
    expect(failures.join("\n")).toContain("readiness_check_failed");
    system.allowStderr({ msg: "pg_pool_idle_client_error", reason: "flyten avbryter selv databasetilkoblingene (rollen mister LOGIN) for å bevise 503 under utfall" });
    system.allowStderr({ msg: "readiness_check_failed", match: { check: "database" }, reason: "flyten venter selv på /ready 503 under utfallet, og sonden logger det" });
    expect(await system.startupFailures()).toEqual([]);
  });

  flow.step("ingen modellkall, ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen *_failed", async () => {
    expect(system.vendors.model.callCount).toBe(0);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`CH-01 timings ${JSON.stringify(system.timings)}`);
  });
});
