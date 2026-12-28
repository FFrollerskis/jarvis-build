import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * PE-01: kritiske fysiske handlinger (lås, alarm, garasjeport) gjennom en ekte api-prosess: preview -> mutate (klasse D, step-up) -> Home Assistant (ekte HTTP-fake) -> readback -> journal, ledger, revisjon og varsel -> avstemming.
 * Beviset går på det Home Assistant faktisk mottok (GET/POST), på radene i databasen og på det eieren fikk på Telegram, aldri bare på statuskoder.
 *
 * IKKE bevist her (raden står derfor `planned` med delbevis):
 * - bil: ingen leverandør er valgt (D-64), så adapteren er «unconfigured» og hver bil-handling feiler lukket (negativen under viser det);
 * - de gamle `home-assistant.lock_set`/`alarm_set`: med `JARVIS_PERSONAL_HOME_CRITICAL=on` finnes de ikke i api-prosessen, og ingen produksjonsrute kan kalle dem. Step-up på dem (D-534 b) bevises mot gatewayen i
 *   `modules/tool-gateway/test/wpsys9-legacy-home-step-up.test.ts`;
 * - at en ekte Home Assistant oppfører seg som faken (NOT VERIFIED).
 */
const flow = defineFlow("PE-01");

const LOCK = "lock.sys_front_door";
/** Finnes i Home Assistant, men står IKKE i eierens allowlist. */
const BACK_DOOR = "lock.sys_back_door";
const ALARM = "alarm_control_panel.sys_house";
const GARAGE = "cover.sys_garage";
const CAR = "sys_car_1";

interface Execution {
  readonly outcome: string;
  readonly reason: string | null;
  readonly replayed: boolean;
  readonly action: Row & { readonly action_id: string };
}
interface Preview {
  readonly ok: boolean;
  readonly valid?: boolean;
  readonly reason?: string | null;
  readonly bind?: Record<string, unknown>;
  readonly state?: Record<string, unknown>;
}

describe(`${flow.id} kritiske fysiske handlinger: preview, mutate (klasse D, step-up), HA-readback, journal, varsel og avstemming`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  let telegramBridge: OwnerDevice;
  let voiceGateway: OwnerDevice;
  let bWeb: OwnerDevice;
  let haToken: string;
  let alarmCode: string;
  let chatId: string;
  /** Raden fra det første positive steget: brukes av negativene og tenant-proben. */
  let firstActionId: string;

  const ha = () => system.vendors.homeassistant;
  const haRequests = () => system.world.requests("homeassistant");
  /** Alle kommandoer Home Assistant har mottatt: sti og kropp. */
  const posts = (): Array<[string, unknown]> => haRequests().filter((r) => r.method === "POST").map((r) => [r.path, JSON.parse(r.bodyText) as unknown]);
  const journal = (tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of("personal_action_journal", tenant.tenantId);
  const ledger = async (key: string): Promise<Row[]> => system.rows.of("tool_executions", owner.tenantId, { column: "idempotency_key", value: key });
  const audit = async (action: string): Promise<Row[]> => (await system.rows.audit(owner.tenantId)).filter((r) => r["tool_id"] === "home-assistant" && r["action"] === action);
  /** Eierens klasse D-varsler (Telegram), nyeste sist. */
  const notices = (): string[] => system.vendors.telegram.sent.filter((m) => m.chatId === chatId && m.text.startsWith("Klasse D")).map((m) => m.text);

  const act = (device: OwnerDevice, route: "preview" | "read" | "mutate" | "reconcile" | "list", body: Record<string, unknown>): Promise<HttpResult> =>
    device.post(`/personal/actions/${route}`, { grant_token: device.grantToken, ...body });
  const mutate = async (action: string, parameters: Record<string, unknown>, key: string, domain: "home" | "car" = "home"): Promise<Execution> => {
    const res = await act(web, "mutate", { domain, action, parameters, idempotency_key: key });
    expect(res.status, res.text).toBe(200);
    return (res.body as { execution: Execution }).execution;
  };
  const preview = async (action: string, parameters: Record<string, unknown>): Promise<Preview> => {
    const res = await act(web, "preview", { domain: "home", action, parameters });
    expect(res.status, res.text).toBe(200);
    return res.body as Preview;
  };
  const reconcile = async (actionId: string): Promise<Record<string, unknown>> => {
    const res = await act(web, "reconcile", { action_id: actionId });
    expect(res.status, res.text).toBe(200);
    return (res.body as { reconciliation: Record<string, unknown> }).reconciliation;
  };

  beforeAll(async () => {
    system = await System.create({ label: "pe01" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    haToken = `sys-ha-${randomBytes(16).toString("hex")}`;
    alarmCode = `sys-alarm-${randomBytes(12).toString("hex")}`;
    const telegramToken = `sys-tg-${randomBytes(16).toString("hex")}`;
    const carCredential = `sys-car-${randomBytes(12).toString("hex")}`;
    chatId = String(900_000_000 + randomInt(1_000_000));
    system.scanner.addCanary("ha_token", haToken);
    system.scanner.addCanary("alarm_code", alarmCode);
    system.scanner.addCanary("telegram_token", telegramToken);
    system.scanner.addCanary("car_credential", carCredential);
    // Faken godtar bare eierens token; en annen verdi gir 401 og står som `<rejected>` i forespørselsloggen.
    ha().expectToken(haToken).set(LOCK, "unlocked").set(BACK_DOOR, "locked").set(ALARM, "disarmed").set(GARAGE, "open");
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_PERSONAL_HOME_CRITICAL: "on",
        JARVIS_PERSONAL_CAR: "on",
        JARVIS_HA_BASE_URL: `${system.world.url}/ha`,
        JARVIS_HA_TOKEN: haToken,
        JARVIS_PERSONAL_HOME_TARGETS: `${LOCK},${ALARM},${GARAGE}`,
        JARVIS_PERSONAL_HOME_SETTLE_MS: "4000",
        JARVIS_PERSONAL_HOME_SETTLE_BY_DOMAIN: "alarm_control_panel=4000",
        JARVIS_PERSONAL_HOME_ALARM_CODE: alarmCode,
        JARVIS_PERSONAL_CAR_TARGETS: CAR,
        JARVIS_PERSONAL_CAR_CREDENTIAL: carCredential,
        JARVIS_TELEGRAM_TOKEN: telegramToken,
        JARVIS_TELEGRAM_CHAT_ID: chatId
      }
    });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-pe01-web", kind: "web_browser" });
    telegramBridge = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-pe01-tg", kind: "telegram_gateway" });
    voiceGateway = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-pe01-voice", kind: "voice_gateway" });
    bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-pe01-b-web", kind: "web_browser" });
    await web.authorize({ channel: "web" });
    await telegramBridge.authorize({ channel: "telegram" });
    await voiceGateway.authorize({ channel: "voice" });
    await bWeb.authorize({ channel: "web" });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("api-prosessen har de herdede hjemmehandlingene og ikke de gamle lås-/alarmverktøyene, og bil-adapteren er ærlig «ikke konfigurert»", async () => {
    await api.proc.flush();
    const lines = api.proc.allOutput().split("\n");
    const logged = (msg: string): unknown => JSON.parse(lines.find((l) => l.includes(`"msg":"${msg}"`)) ?? "{}");
    expect(logged("personal_twin")).toMatchObject({
      home_critical: { targets: 3, settle_ms: 4_000, alarm_settle_ms: 4_000 },
      car: { targets: 1, adapter: "unconfigured", live: "BLOCKED_EXTERNAL" }
    });
    // Det filteret faktisk fjernet fra verktøyene api-prosessen registrerer (logges der det kjører), ikke en påstand i oppstartsloggen.
    expect(logged("personal_twin_legacy_removed")).toEqual({ msg: "personal_twin_legacy_removed", removed: ["home-assistant.lock_set", "home-assistant.alarm_set"] });
  });

  flow.step("eieren forhåndsviser og låser døra: bindeverdien sendes med, Home Assistant får nøyaktig ett lock.lock, readback viser «locked», journal, ledger, revisjon og varsel stemmer, og samme nøkkel sender aldri en ny kommando", async () => {
    const seen = await preview("critical_lock", { entity: LOCK, locked: true });
    expect(seen).toMatchObject({ ok: true, valid: true, reason: null, bind: { expected_state: "unlocked" }, state: { state: "unlocked", locked: false } });
    expect(posts(), "forhåndsvisning endrer ingenting").toEqual([]);

    const first = await mutate("critical_lock", { entity: LOCK, locked: true, ...seen.bind }, "sys-pe01-lock-0001");
    expect(first).toMatchObject({
      outcome: "SUCCESS", reason: null, replayed: false,
      action: { status: "applied", failure_code: null, notified: true, risk_class: "D", risk_direction: "reduces", target_ref: LOCK, source: "owner_route", actor_person_id: owner.personId, memory_space_id: "personal" }
    });
    expect(first.action["before_state"]).toMatchObject({ state: "unlocked" });
    expect(first.action["after_state"]).toMatchObject({ state: "locked" });
    expect(posts()).toEqual([["/ha/api/services/lock/lock", { entity_id: LOCK }]]);
    expect(haRequests().map((r) => r.headers["authorization"]), "hvert kall til Home Assistant bærer eierens token (ellers <rejected> eller ingen header)").toEqual(haRequests().map(() => "<masked>"));
    expect(ha().stateOf(LOCK)).toBe("locked");
    expect((await ledger("sys-pe01-lock-0001")).map((r) => [r["tool_id"], r["action"], r["status"]])).toEqual([["home-assistant", "critical_lock", "succeeded"]]);
    expect((await audit("critical_lock")).map((r) => r["type"])).toContain("tool.executed");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("Klasse D-handling utført");
    expect(notices()[0]).toContain("Verktøy: home-assistant.critical_lock");
    expect(notices()[0]).toContain(`lås ${LOCK}: unlocked -> locked`);

    const again = await mutate("critical_lock", { entity: LOCK, locked: true, ...seen.bind }, "sys-pe01-lock-0001");
    expect(again).toMatchObject({ outcome: "SUCCESS", replayed: true, action: { action_id: first.action.action_id } });
    expect(posts()).toHaveLength(1);
    firstActionId = first.action.action_id;
  });

  flow.step("alarmen armeres: «arming» regnes aldri som ferdig, readback venter til armed_away, og alarmkoden går bare til Home Assistant", async () => {
    const seen = await preview("critical_alarm", { entity: ALARM, armed: true, mode: "away" });
    expect(seen).toMatchObject({ valid: true, bind: { expected_state: "disarmed" } });
    ha().transitionNextService(3);
    const readsBefore = haRequests().filter((r) => r.method === "GET").length;
    const armed = await mutate("critical_alarm", { entity: ALARM, armed: true, mode: "away", ...seen.bind }, "sys-pe01-alarm-0001");
    expect(armed).toMatchObject({ outcome: "SUCCESS", action: { status: "applied", after_state: { state: "armed_away", armed: true, settled: true } } });
    expect(posts().at(-1)).toEqual(["/ha/api/services/alarm_control_panel/alarm_arm_away", { entity_id: ALARM, code: alarmCode }]);
    // Minst: lesing før kommandoen, tre «arming»-lesinger og så armed_away - altså ventet den gjennom overgangen i stedet for å godta den.
    expect(haRequests().filter((r) => r.method === "GET").length - readsBefore).toBeGreaterThanOrEqual(5);

    const stored = JSON.stringify([await journal(), await system.rows.of("tool_executions", owner.tenantId), await system.rows.audit(owner.tenantId)]);
    expect(stored).not.toContain(alarmCode);
    expect(stored).not.toContain(haToken);
    expect(system.vendors.telegram.sent.map((m) => m.text).join("\n")).not.toContain(alarmCode);
  });

  flow.step("garasjeporten lukkes: «closing» er ikke lukket, og først når porten er lukket er handlingen utført", async () => {
    const seen = await preview("critical_cover", { entity: GARAGE, target: "closed" });
    expect(seen).toMatchObject({ valid: true, bind: { expected_state: "open" } });
    ha().transitionNextService(2);
    const closed = await mutate("critical_cover", { entity: GARAGE, target: "closed", ...seen.bind }, "sys-pe01-garage-0001");
    expect(closed).toMatchObject({ outcome: "SUCCESS", action: { status: "applied", before_state: { state: "open" }, after_state: { state: "closed" } } });
    expect(posts().at(-1)).toEqual(["/ha/api/services/cover/close_cover", { entity_id: GARAGE }]);
    expect(notices().at(-1)).toContain(`cover ${GARAGE}: open -> closed`);
  });

  flow.negative("uten step-up sendes INGENTING til Home Assistant: Telegram og tale får verken utføre eller avstemme, og en talegateway kan ikke påstå å være web", async () => {
    const wire = haRequests().length;
    const rows = (await journal()).length;
    const sent = notices().length;
    for (const [device, channel] of [[telegramBridge, "telegram"], [voiceGateway, "voice"]] as const) {
      for (const [route, body] of [
        ["mutate", { domain: "home", action: "critical_lock", parameters: { entity: LOCK, locked: false }, idempotency_key: `sys-pe01-weak-${channel}` }],
        ["reconcile", { action_id: firstActionId }]
      ] as const) {
        const res = await act(device, route, body);
        expect([res.status, res.body], `${channel} ${route}`).toEqual([403, expect.objectContaining({ error: "step_up_required", reason: `step_up_required:channel_${channel}_not_allowed` })]);
      }
    }
    const spoofed = await voiceGateway.tryAuthorize({ channel: "web" });
    expect(spoofed.ok).toBe(false);
    expect(haRequests()).toHaveLength(wire);
    expect(await journal()).toHaveLength(rows);
    expect(notices()).toHaveLength(sent);
    expect((await ledger("sys-pe01-weak-telegram")).concat(await ledger("sys-pe01-weak-voice"))).toEqual([]);
    expect(ha().stateOf(LOCK)).toBe("locked");
  });

  flow.negative("utenfor allowlisten, endret forutsetning og fastlåst lås avslås før noen kommando: ingenting endres i Home Assistant", async () => {
    const wire = haRequests().length;
    const commands = posts().length;
    // Bakdøra finnes i Home Assistant, men eieren har ikke listet den: ikke engang en lesing sendes.
    expect(await preview("critical_lock", { entity: BACK_DOOR, locked: false })).toMatchObject({ ok: false, reason: "home_target_not_authorized" });
    const back = await mutate("critical_lock", { entity: BACK_DOOR, locked: false }, "sys-pe01-backdoor-0001");
    expect(back).toMatchObject({ outcome: "FAILED", reason: "home_target_not_authorized", action: { status: "failed" } });
    expect(haRequests()).toHaveLength(wire);
    expect(ha().stateOf(BACK_DOOR)).toBe("locked");

    // Forutsetningen fra forhåndsvisningen stemmer ikke lenger (døra er åpnet fysisk etterpå).
    const seen = await preview("critical_lock", { entity: LOCK, locked: false });
    expect(seen.bind).toEqual({ expected_state: "locked" });
    ha().set(LOCK, "unlocked");
    const stale = await mutate("critical_lock", { entity: LOCK, locked: false, ...seen.bind }, "sys-pe01-stale-0001");
    expect(stale).toMatchObject({ outcome: "FAILED", reason: "preflight_invalid:precondition_changed", action: { status: "failed" } });
    ha().set(LOCK, "jammed");
    const jammed = await mutate("critical_lock", { entity: LOCK, locked: true }, "sys-pe01-jammed-0001");
    expect(jammed).toMatchObject({ outcome: "FAILED", reason: "preflight_invalid:lock_jammed", action: { status: "failed" } });
    expect(posts()).toHaveLength(commands);
  });

  flow.negative("bil: ingen leverandør er valgt, så hver bil-handling feiler lukket og ingenting går ut - heller ikke for et kjøretøy eieren har listet", async () => {
    const wire = haRequests().length;
    const res = await act(web, "preview", { domain: "car", action: "lock", parameters: { vehicle_id: CAR } });
    expect([res.status, res.body], res.text).toEqual([200, expect.objectContaining({ ok: false, reason: expect.stringContaining("car_provider_not_configured") })]);
    const locked = await mutate("lock", { vehicle_id: CAR }, "sys-pe01-car-0001", "car");
    expect(locked).toMatchObject({ outcome: "FAILED", action: { domain: "car", status: "failed" } });
    expect(locked.reason).toContain("car_provider_not_configured");
    expect(haRequests()).toHaveLength(wire);
  });

  flow.negative("feil sluttilstand blir aldri «ok»: en lås som setter seg fast og en port som henger gir avvik med eget varsel, og samme nøkkel sender aldri kommandoen på nytt", async () => {
    ha().set(LOCK, "unlocked");
    ha().jamNextService("jammed");
    const jam = await mutate("critical_lock", { entity: LOCK, locked: true }, "sys-pe01-jam-0001");
    expect(jam).toMatchObject({ outcome: "MISMATCH", reason: "postcondition_mismatch", action: { status: "outcome_unknown", failure_code: "postcondition_mismatch", after_state: { state: "jammed" } } });
    expect((await ledger("sys-pe01-jam-0001")).map((r) => r["status"])).toEqual(["unverified"]);
    expect((await audit("critical_lock")).map((r) => r["type"])).toContain("tool.postcondition_unverified");
    expect(notices().at(-1)).toContain("UTFØRT MEN IKKE VERIFISERT");
    const commands = posts().length;
    const replay = await mutate("critical_lock", { entity: LOCK, locked: true }, "sys-pe01-jam-0001");
    expect(replay).toMatchObject({ outcome: "MISMATCH", replayed: true, action: { status: "outcome_unknown" } });
    expect(posts()).toHaveLength(commands);

    ha().set(GARAGE, "open");
    ha().ignoreNextService();
    const stuck = await mutate("critical_cover", { entity: GARAGE, target: "closed" }, "sys-pe01-stuck-0001");
    expect(stuck).toMatchObject({ outcome: "MISMATCH", action: { status: "outcome_unknown", after_state: { state: "open" } } });
    expect(posts().at(-1)).toEqual(["/ha/api/services/cover/close_cover", { entity_id: GARAGE }]);
  });

  flow.step("utfall ukjent avstemmes mot Home Assistant: utført tross 500-svar blir applied, det som ikke kan bevises står som ukjent, og avstemmingen leser bare - aldri en ny kommando", async () => {
    ha().set(LOCK, "locked");
    ha().failNextService(500, { apply: true });
    const lost = await mutate("critical_lock", { entity: LOCK, locked: false }, "sys-pe01-lost-0001");
    expect(lost).toMatchObject({ outcome: "UNKNOWN", action: { status: "outcome_unknown" } });
    expect(lost.reason).toContain("outcome_unknown:home_service_http_500");
    expect(notices().at(-1)).toContain("UTFALL UKJENT");
    const commands = posts().length;
    expect(await reconcile(lost.action.action_id)).toMatchObject({
      resolution: "applied", basis: "postcondition_observed", replayed: false, output_trust: "untrusted", observed_state: { state: "unlocked" },
      action: { status: "applied", failure_code: null, reconcile_attempts: 1 }
    });
    const reconciled = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "personal.action_reconciled");
    expect(reconciled.map((r) => [r["decision"], r["reason"]])).toEqual([["ALLOW", "postcondition_observed"]]);
    const reads = haRequests().length;
    expect(await reconcile(lost.action.action_id)).toMatchObject({ resolution: "already_terminal", replayed: true });
    expect(haRequests(), "en avgjort rad leses ikke på nytt").toHaveLength(reads);

    ha().set(GARAGE, "open", { lastChanged: new Date(Date.now() - 3_600_000) });
    ha().failNextService(500);
    const unsent = await mutate("critical_cover", { entity: GARAGE, target: "closed" }, "sys-pe01-unsent-0001");
    expect(unsent.outcome).toBe("UNKNOWN");
    expect(await reconcile(unsent.action.action_id)).toMatchObject({ resolution: "unknown", basis: "too_recent_for_failed_proof", action: { status: "outcome_unknown", reconcile_attempts: 1 } });
    expect(posts()).toHaveLength(commands + 1);
    expect(ha().stateOf(GARAGE)).toBe("open");
  });

  flow.negative("flagg AV: en api uten personlig-flaggene har ingen kritiske ruter (404), ingen spor i oppstartsloggen, og ingenting sendes til Home Assistant", async () => {
    const off = await system.startApi({ name: "api-off", flags: { JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_HA_BASE_URL: `${system.world.url}/ha`, JARVIS_HA_TOKEN: haToken } });
    const offWeb = await OwnerDevice.enroll({ baseUrl: off.baseUrl, db: system.db, tenant: owner, deviceId: "dev-pe01-off", kind: "web_browser" });
    await offWeb.authorize({ channel: "web" });
    const wire = haRequests().length;
    for (const route of ["preview", "mutate", "reconcile", "list"]) {
      const res = await offWeb.post(`/personal/actions/${route}`, {
        grant_token: offWeb.grantToken, domain: "home", action: "critical_lock", parameters: { entity: LOCK, locked: false }, idempotency_key: "sys-pe01-off-0001"
      });
      expect(res.status, route).toBe(404);
    }
    expect(haRequests()).toHaveLength(wire);
    await off.proc.flush();
    expect(off.proc.allOutput()).not.toContain('"msg":"personal_twin');
  });

  flow.tenantProbe("tenant b får verken se, forhåndsvise, utføre eller avstemme eierens kritiske handlinger: avslått som ikke-eier, ingenting til Home Assistant, og journalen er usynlig for b under RLS", async () => {
    const wire = haRequests().length;
    const rows = (await journal()).length;
    for (const [route, body] of [
      ["preview", { domain: "home", action: "critical_lock", parameters: { entity: LOCK, locked: true } }],
      ["read", { domain: "home", parameters: { entity: LOCK } }],
      ["mutate", { domain: "home", action: "critical_lock", parameters: { entity: LOCK, locked: true }, idempotency_key: "sys-pe01-b-0001" }],
      ["reconcile", { action_id: firstActionId }],
      ["list", { domain: "home" }]
    ] as const) {
      const res = await act(bWeb, route, body);
      expect([res.status, res.body], route).toEqual([403, expect.objectContaining({ error: "owner_required" })]);
    }
    expect(haRequests()).toHaveLength(wire);
    expect(await journal()).toHaveLength(rows);
    expect(await journal(tenantB)).toEqual([]);

    /** Rader runtime-rollen (RLS) ser når konteksten er tenanten OG personal-rommet (journalen er styrt av begge). */
    const visible = (tenant: TenantSeed): Promise<Row[]> =>
      system.db.asTenant(tenant.tenantId, async (client) => {
        await client.query("SELECT set_config('jarvis.memory_spaces', 'personal', true)");
        return (await client.query("SELECT tenant_id, target_ref FROM personal_action_journal")).rows as Row[];
      });
    expect(await visible(tenantB)).toEqual([]);
    expect((await visible(owner)).length).toBe(rows);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["personal_action_journal", "tool_executions", "audit_events"]) expect(report.populated, table).toContain(table);

    // b ble nektet fordi den er b: eieren ser sine egne handlinger.
    const mine = await act(web, "list", { domain: "home", status: "applied" });
    expect(mine.status, mine.text).toBe(200);
    expect((mine.body as { actions: Array<{ action_id: string }> }).actions.map((a) => a.action_id)).toContain(firstActionId);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
