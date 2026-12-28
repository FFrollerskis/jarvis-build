import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * PO-07: eieren gir en autonomi-binding, løperen utfører den, eieren tilbakekaller den, og handlingen utføres ikke mer; deretter gjenopprettes den og en ny gis, og den virker igjen. Ekte api-prosess,
 * ekte Postgres (RLS), ekte situasjonsløper (15 s) og ekte Telegram-kall mot faken. Bindingene opprettes og gjenopprettes gjennom eier-flaten (`/executive/mutate`).
 *
 * Forutsetninger satt som databaseadministrator: situasjonene i stadiet `suggest` (nås ellers bare fra hjemmesignaler, ingen HA-fake, eller de daglige sveipene) og tenant B sin binding (B har ingen eier-vei,
 * se den negative testen). Utvalget, kravet om binding, kallet gjennom verktøyporten, tilbakekallingen, gjenopprettingen og revisjonssporet går hele den ekte veien. En negativ test skriver dessuten en rad med blanktegn
 * i domenenavnet utenom applikasjonen (slik en rad fra før navneregelen kunne se ut) og viser at Autoritet-senteret tåler den.
 *
 * Domenet `sys-po07-behold` beholder bindingen sin og viser at løperen fortsatt handler etter tilbakekallingen, så «ingen handling» i det andre domenet ikke er tomt.
 */
const flow = defineFlow("PO-07");

const TELEGRAM_TOKEN = `sys-tg-${randomBytes(10).toString("hex")}`;
const TELEGRAM_CHAT_ID = String(45_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));
const REVOKED = "infra";
const KEPT = "sys-po07-behold";
const marker = (name: string): string => `sys-po07-${name}-${randomBytes(4).toString("hex")}`;
const MARK_BROAD = marker("bred");
const MARK_RULE = marker("regel");
const MARK_KEPT = marker("behold");
const MARK_B = marker("b");
const MARK_NEW = marker("ny");
const RULE = "incident:incident_active";
const TICK_MS = 15_000;

describe(`${flow.id} autonomi: gi, utføre, tilbakekalle, gjenopprette og gi på nytt`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  let watch: OwnerDevice;
  let bWeb: OwnerDevice;
  let situationCount = 0;

  const sent = (text: string): number => system.vendors.telegram.sent.filter((message) => message.text.includes(text)).length;
  const mutate = (device: OwnerDevice, action: string, parameters: Record<string, unknown>): Promise<HttpResult> => device.post("/executive/mutate", { grant_token: device.grantToken, action, parameters });
  const revoke = (device: OwnerDevice, domain: string): Promise<HttpResult> => mutate(device, "revoke_autonomy_binding", { domain });
  const restore = (device: OwnerDevice, domain: string): Promise<HttpResult> => mutate(device, "restore_autonomy_binding", { domain });
  const give = (device: OwnerDevice, domain: string, message: unknown, extra: Record<string, unknown> = {}): Promise<HttpResult> =>
    mutate(device, "set_autonomy_binding", { domain, tool_id: "telegram", action: "notify", parameters: { message }, ...extra });
  const auditRows = async (type: string): Promise<Row[]> => (await system.rows.audit(owner.tenantId)).filter((row) => row["type"] === type);
  const bindings = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("situation_autonomy_policies", tenant.tenantId);
  const scopes = async (tenant: TenantSeed): Promise<string[]> => (await bindings(tenant)).map((row) => `${String(row["domain"])}|${String(row["scope_key"])}`).sort();

  /** Kun tenant B (som ikke har en eier-vei): bindingen settes i databasen til isolasjonsproben. */
  const bindDirect = async (tenant: TenantSeed, domain: string, message: string): Promise<void> => {
    await system.db.adminPool.query(
      "INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, actor_person_id) VALUES ($1, 'business', $2, '*', 'telegram', 'notify', $3, $4)",
      [tenant.tenantId, domain, JSON.stringify({ message }), tenant.personId]
    );
  };
  /** En situasjon som venter på handling (stadium `suggest`), slik motoren ville lagret den. Begrunnelsen bærer id-en, så varslene kan knyttes til situasjonen. */
  const suggest = async (domain: string, tenant: TenantSeed = owner): Promise<string> => {
    const id = `sit-sys-po07-${(situationCount += 1)}`;
    await system.db.adminPool.query(
      "INSERT INTO situations (situation_id, tenant_id, memory_space_id, domain, detection_key, stage, priority, confidence, reason) VALUES ($1, $2, 'business', $3, $4, 'suggest', 'high', 0.9, $5)",
      [id, tenant.tenantId, domain, id, `forutsetning ${id}`]
    );
    return id;
  };
  /** Rader runtime-rollen ser med RLS-konteksten serveren setter: tabellene har i tillegg en RESTRICTIVE rompolicy (`jarvis.memory_spaces`), så `visibleTo` alene ville vist tomt for alle. */
  const seenAs = (tenant: TenantSeed, table: "situation_autonomy_policies" | "situations", spaces = "business"): Promise<string[]> =>
    system.db.asTenant(tenant.tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces]);
      const res = await client.query(`SELECT tenant_id, domain FROM ${table} ORDER BY tenant_id, domain`);
      return (res.rows as Array<{ tenant_id: string; domain: string }>).map((row) => `${row.tenant_id}|${row.domain}`);
    });
  const situation = async (id: string): Promise<Row> => (await system.rows.of("situations", owner.tenantId, { column: "situation_id", value: id }))[0] as Row;
  /** Revisjonsradene for utførte `telegram.notify` fra løperen: hver auto-handling gir to (den bundne handlingen og eierens «Jarvis utførte en handling»-varsel). */
  const notifications = async (): Promise<Row[]> =>
    (await system.rows.audit(owner.tenantId)).filter((row) => row["type"] === "tool.executed" && row["tool_id"] === "telegram" && row["action"] === "notify" && String(row["session_id"]).endsWith("-situation-signals"));
  const actedNotices = (): number => system.vendors.telegram.sent.filter((message) => message.text.startsWith("Jarvis utførte en handling")).length;

  beforeAll(async () => {
    system = await System.create({ label: "po-07" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    // Harnesset oppretter bare det personlige rommet; situasjonene og bindingene bor i `business`.
    for (const [index, tenant] of [owner, tenantB].entries()) {
      await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business') ON CONFLICT DO NOTHING", [`business-sys-po07-${index}`, tenant.tenantId]);
    }
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_CONTROL_AUTONOMY_REVOKE: "on", JARVIS_CONTROL_AUTONOMY_GRANT: "on", JARVIS_SITUATION_SIGNALS: "on", JARVIS_SITUATION_INCIDENTS: "on", JARVIS_SITUATION_BUS_INTERVAL_SECONDS: "15",
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN, JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID, JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po07-web", kind: "web_browser" });
    watch = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po07-watch", kind: "watch" });
    bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-po07-b-web", kind: "web_browser" });
    await web.authorize({ channel: "web", memorySpace: "business" });
    await watch.authorize({ channel: "watch", memorySpace: "business" });
    await bWeb.authorize({ channel: "web", memorySpace: "business" });
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  }, 60_000);

  flow.step("eieren gir bindingene gjennom eier-flaten: rad og revisjon med før-bilde `null`, svaret gjentar aldri parametrene", async () => {
    for (const [domain, message, extra] of [[REVOKED, MARK_BROAD, {}], [REVOKED, MARK_RULE, { rule: RULE }], [KEPT, MARK_KEPT, {}]] as const) {
      const res = await give(web, domain, message, extra);
      expect(res.status, res.text).toBe(200);
      expect(res.body).toMatchObject({ ok: true, data: { domain, memory_space: "business", tool_id: "telegram", action: "notify", enabled: true, replaced: false } });
      expect(res.text).not.toContain(message);
    }
    await bindDirect(tenantB, REVOKED, MARK_B);
    expect(await scopes(owner)).toEqual([`${REVOKED}|*`, `${REVOKED}|rule:${RULE}`, `${KEPT}|*`]);
    const granted = await auditRows("autonomy_binding.granted");
    expect(granted.map((row) => [(row["payload"] as { domain: string }).domain, (row["payload"] as { before: unknown }).before])).toEqual([[REVOKED, null], [REVOKED, null], [KEPT, null]]);
  }, 30_000);

  flow.step("med binding: situasjonsløperen utfører den bundne handlingen for begge domener", async () => {
    // Løperen handler bare i rom der eieren har et påslått abonnement (ekte rute).
    const subscribed = await web.post("/situations/signals/subscriptions/subscribe", { grant_token: web.grantToken, source: "incident", event_type: "incident_active", filter: {}, enabled: true });
    expect(subscribed.status, subscribed.text).toBe(200);
    await suggest(REVOKED, tenantB);
    const first = await suggest(REVOKED);
    const kept = await suggest(KEPT);
    await until("auto-act", async () => (sent(MARK_BROAD) === 1 && sent(MARK_KEPT) === 1 && actedNotices() === 2 ? true : undefined), 3 * TICK_MS, 250);
    for (const id of [first, kept]) {
      const row = await until(`act ${id}`, async () => {
        const found = await situation(id);
        return found["act_result"] === null ? undefined : found;
      }, 15_000, 200);
      expect([row["act_tool_id"], row["act_action"], row["act_result"]]).toEqual(["telegram", "notify", "succeeded"]);
      const ledger = await system.rows.of("tool_executions", owner.tenantId, { column: "idempotency_key", value: row["act_idempotency_key"] });
      expect(ledger.map((entry) => [entry["tool_id"], entry["action"], entry["status"]])).toEqual([["telegram", "notify", "succeeded"]]);
    }
    expect(await notifications()).toHaveLength(4);
    // Løperen betjener kun eierens tenant: tenant B sin binding utløser ingenting.
    expect(sent(MARK_B)).toBe(0);
  }, 90_000);

  flow.negative("tilbakekall krever signert eierkanal og eieren selv; avslaget endrer ingen binding", async () => {
    const before = await scopes(owner);
    const fromWatch = await revoke(watch, REVOKED);
    expect([fromWatch.status, fromWatch.body]).toEqual([403, { error: "step_up_required", reason: "step_up_required:channel_watch_not_allowed" }]);
    // Tenant B har en signert eierkanal for SIN tenant, men er ikke plattformeieren: klasse C uten mandat avslås i verktøyporten og revideres i B sin egen logg.
    const fromB = await revoke(bWeb, REVOKED);
    expect([fromB.status, fromB.body]).toEqual([403, { error: "tool_denied", reason: "class_c_no_mandate" }]);
    const denied = (await system.rows.audit(tenantB.tenantId)).filter((row) => row["type"] === "tool.denied");
    expect(denied.map((row) => [row["tool_id"], row["action"], row["reason"]])).toEqual([["executive", "revoke_autonomy_binding", "class_c_no_mandate"]]);
    expect(await scopes(owner)).toEqual(before);
    expect(await scopes(tenantB)).toEqual([`${REVOKED}|*`]);
  }, 30_000);

  flow.negative("å gi eller gjenopprette autonomi krever signert eierkanal og eieren selv, og et ukjent mål eller en ugyldig parameter avslås; ingenting skrives", async () => {
    const before = await scopes(owner);
    const granted = (await auditRows("autonomy_binding.granted")).length;
    for (const res of [await give(watch, REVOKED, "x"), await restore(watch, REVOKED)]) {
      expect([res.status, res.body]).toEqual([403, { error: "step_up_required", reason: "step_up_required:channel_watch_not_allowed" }]);
    }
    // Tenant B sin eier er ikke plattformeieren: handlingene er eier-kun i selve definisjonen.
    for (const res of [await give(bWeb, REVOKED, "x"), await restore(bWeb, REVOKED)]) expect([res.status, res.body]).toEqual([403, { error: "tool_denied", reason: "owner_only" }]);
    const unknown = await mutate(web, "set_autonomy_binding", { domain: REVOKED, tool_id: "finnes_ikke", action: "gjor_noe" });
    expect([unknown.status, (unknown.body as { reason: string }).reason]).toEqual([403, expect.stringContaining("action_not_bindable")]);
    const invalid = await give(web, REVOKED, 7);
    expect([invalid.status, (invalid.body as { reason: string }).reason]).toEqual([403, expect.stringContaining("bad_parameters:message:invalid_type")]);
    expect(await scopes(owner)).toEqual(before);
    expect(await scopes(tenantB)).toEqual([`${REVOKED}|*`]);
    expect(await auditRows("autonomy_binding.granted")).toHaveLength(granted);
  }, 30_000);

  flow.step("eieren tilbakekaller: alle bindinger i domenet slettes med førbilde i revisjonssporet", async () => {
    const res = await revoke(web, REVOKED);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { removed: true } });
    expect([...((res.body as { data: { removed_scopes: string[] } }).data.removed_scopes)].sort()).toEqual(["*", "rule:incident:incident_active"]);
    expect(await scopes(owner)).toEqual([`${KEPT}|*`]);
    const requested = (await system.rows.audit(owner.tenantId)).filter((row) => row["type"] === "autonomy_binding.revoke_requested");
    expect(requested).toHaveLength(1);
    const payload = requested[0]?.["payload"] as { domain: string; existed: boolean; before: Record<string, unknown>; before_scoped: Array<Record<string, unknown>> };
    expect([payload.domain, payload.existed, payload.before["tool_id"], payload.before["action"], payload.before["parameters"]]).toEqual([REVOKED, true, "telegram", "notify", { message: MARK_BROAD }]);
    expect(payload.before_scoped.map((row) => [row["scope_key"], row["parameters"]])).toEqual([["rule:incident:incident_active", { message: MARK_RULE }]]);

    const again = await revoke(web, REVOKED);
    expect([again.status, again.body]).toMatchObject([200, { ok: true, data: { removed: false, removed_scopes: [] } }]);
  }, 30_000);

  flow.step("etter tilbakekall: en ny situasjon i domenet utløser ingen handling, mens domenet som beholdt bindingen fortsatt handler", async () => {
    const before = system.vendors.telegram.sent.length;
    const audited = (await notifications()).length;
    const next = await suggest(REVOKED);
    const keptAgain = await suggest(KEPT);
    await until("kept acts", async () => (sent(MARK_KEPT) === 2 && actedNotices() === 3 ? true : undefined), 3 * TICK_MS, 250);
    // Én full tikk til, så en sen handling i det tilbakekalte domenet ville kommet.
    await sleep(TICK_MS + 2_000);
    expect([sent(MARK_BROAD), sent(MARK_RULE), sent(MARK_B)]).toEqual([1, 0, 0]);
    expect([system.vendors.telegram.sent.length - before, sent(next)]).toEqual([2, 0]);
    expect((await notifications()).length - audited).toBe(2);
    expect((await situation(keptAgain))["act_result"]).toBe("succeeded");
    const untouched = await situation(next);
    expect([untouched["stage"], untouched["status"], untouched["act_tool_id"], untouched["act_idempotency_key"]]).toEqual(["suggest", "open", null, null]);
  }, 90_000);

  flow.step("eieren gjenoppretter fra Autoritet-senteret: bindingene kommer tilbake nøyaktig, og den ventende situasjonen blir utført", async () => {
    const center = await web.post("/control/center", { grant_token: web.grantToken, center: "authority" });
    expect(center.status, center.text).toBe(200);
    const actions = ((center.body as { data: { report: { actions: Array<{ id: string; endpoint: string; body: unknown }> } } }).data.report?.actions) ?? [];
    const action = actions.find((a) => a.id === `authority.restore_autonomy:business:${REVOKED}`);
    expect(action, JSON.stringify(actions.map((a) => a.id))).toMatchObject({ endpoint: "/executive/mutate", body: { action: "restore_autonomy_binding", parameters: { domain: REVOKED } } });
    const pending = (await system.rows.of("situations", owner.tenantId)).filter((row) => row["domain"] === REVOKED && row["act_idempotency_key"] === null);
    expect(pending).toHaveLength(1);

    const res = await restore(web, REVOKED);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { restored: true, restored_scopes: ["*", `rule:${RULE}`] } });
    expect(await scopes(owner)).toEqual([`${REVOKED}|*`, `${REVOKED}|rule:${RULE}`, `${KEPT}|*`]);
    const restored = await auditRows("autonomy_binding.restored");
    expect(restored).toHaveLength(1);
    expect((restored[0]?.["payload"] as { restored_count: number; source_audit_id: unknown }).restored_count).toBe(2);
    await until("acts again", async () => (sent(MARK_BROAD) === 2 && actedNotices() === 4 ? true : undefined), 3 * TICK_MS, 250);
    expect((await situation(String(pending[0]?.["situation_id"])))["act_result"]).toBe("succeeded");
    const again = await restore(web, REVOKED);
    expect([again.status, again.body]).toMatchObject([200, { ok: true, data: { restored: false } }]);
    expect(await auditRows("autonomy_binding.restored")).toHaveLength(1);
  }, 90_000);

  flow.step("etter et nytt tilbakekall gir eieren en ny binding, og den virker", async () => {
    expect((await revoke(web, REVOKED)).status).toBe(200);
    const res = await give(web, REVOKED, MARK_NEW);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { replaced: false } });
    const next = await suggest(REVOKED);
    await until("new binding acts", async () => (sent(MARK_NEW) === 1 && actedNotices() === 5 ? true : undefined), 3 * TICK_MS, 250);
    expect([sent(MARK_BROAD), sent(MARK_RULE), sent(MARK_B)]).toEqual([2, 0, 0]);
    expect((await situation(next))["act_result"]).toBe("succeeded");
  }, 90_000);

  flow.negative("et domenenavn med blanktegn avslås på eier-flaten, og en slik rad som alt er skrevet tar ikke ned Autoritet-senteret; den fjernes fra senteret", async () => {
    const odd = `${REVOKED} `;
    const before = await scopes(owner);
    for (const res of [await give(web, odd, "x"), await restore(web, odd), await mutate(web, "pause_domain", { domain: odd, reason: "r" })]) {
      expect([res.status, res.body]).toEqual([403, { error: "tool_denied", reason: "invalid_parameters" }]);
    }
    expect(await scopes(owner)).toEqual(before);

    // En rad skrevet før regelen fantes (her: utenom applikasjonen). `REVOKED` har bindinger, så uten skillet ville to rader fått samme id.
    await system.db.adminPool.query(
      "INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, actor_person_id) VALUES ($1, 'business', $2, '*', 'telegram', 'notify', $3, $4)",
      [owner.tenantId, odd, JSON.stringify({ message: "x" }), owner.personId]
    );
    type Report = { sections: Array<{ id: string; items: Array<{ id: string; status: string }> }>; actions: Array<{ id: string; body: { action: string; parameters: Record<string, unknown> } }> };
    const center = async (): Promise<Report> => {
      const res = await web.post("/control/center", { grant_token: web.grantToken, center: "authority" });
      expect(res.status, res.text).toBe(200);
      return (res.body as { data: { report: Report } }).data.report;
    };
    const report = await center();
    expect(report.actions.map((a) => a.id)).toEqual(expect.arrayContaining(["authority.kill_switch.activate", `authority.revoke_autonomy:business:${KEPT}`, `authority.revoke_autonomy:business:${REVOKED}`]));
    expect(report.sections.find((s) => s.id === "autonomy")!.items.find((i) => i.id === "odd_domain:1")).toMatchObject({ status: "WARN" });
    const remove = report.actions.find((a) => a.id === "authority.revoke_autonomy_odd:1")!;
    expect(remove.body).toEqual({ action: "revoke_autonomy_binding", parameters: { domain: odd } });
    const gone = await mutate(web, remove.body.action, remove.body.parameters);
    expect(gone.status, gone.text).toBe(200);
    expect(await scopes(owner)).toEqual(before);
    expect((await center()).sections.find((s) => s.id === "autonomy")!.items.some((i) => i.id.startsWith("odd_domain"))).toBe(false);
  }, 60_000);

  flow.tenantProbe("tenant B sin binding berøres ikke av eierens tilbakekall, og ingen av dem ser den andres rader", async () => {
    expect(await scopes(tenantB)).toEqual([`${REVOKED}|*`]);
    const b = await system.rows.of("situations", tenantB.tenantId);
    expect(b.map((row) => [row["stage"], row["status"], row["act_tool_id"]])).toEqual([["suggest", "open", null]]);
    const mine = [`${owner.tenantId}|${REVOKED}`, `${owner.tenantId}|${KEPT}`];
    const theirs = `${tenantB.tenantId}|${REVOKED}`;
    expect([await seenAs(owner, "situation_autonomy_policies"), await seenAs(tenantB, "situation_autonomy_policies")]).toEqual([mine, [theirs]]);
    expect([...new Set(await seenAs(tenantB, "situations"))]).toEqual([theirs]);
    expect((await seenAs(owner, "situations")).filter((row) => !row.startsWith(`${owner.tenantId}|`))).toEqual([]);
    expect(await seenAs(owner, "situation_autonomy_policies", "personal"), "uten rommet i konteksten er bindingen usynlig også for eieren").toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events"]));
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 30_000);
});
