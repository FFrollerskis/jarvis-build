import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, until, type ApiHandle, type HttpResult, type OwnerDeviceKind, type Row, type TenantSeed } from "../../../src/index.ts";

/**
 * PO-02: step-up for klasse D og serverens kanalbinding, observe mot enforce. To ekte api-prosesser mot SAMME database (standard `observe` og `enforce`),
 * enheter av hver type innrullert via den ekte billettveien, ekte Ed25519-nøkler og `/session/authorize`. Klasse D-handlingen er «åpne kill switch igjen»
 * (`/executive/mutate`, `deactivate_kill_switch`): den krever en signert enhetsøkt fra en kanal eieren selv sitter foran (web, desktop, api, mobile), mens
 * å STANSE (`activate_kill_switch`) er unntatt og skal virke fra alle flater. Flyten viser kanalkravet; at økten må være SIGNERT viser den ikke (alle grants
 * her er signerte, og det finnes ingen annen inngang å prøve med; se runbooken, «Kjente hull (SYS2a)»). Beviset går på tilstanden i `owner_control_state` og på radene i
 * `audit_events`/`policy_decisions`, ikke bare på statuskoder. Forventningene (enhetstype -> kanal, hvem som er lavtillit) står skrevet ut her og er ikke
 * hentet fra produksjonstabellen de skal prøve.
 */
const flow = defineFlow("PO-02");

type Mode = "observe" | "enforce";
const MODES: readonly Mode[] = ["observe", "enforce"];

interface Client {
  readonly id: string;
  readonly kind: OwnerDeviceKind;
  /** Kanalen enhetstypen faktisk hører til (det en ærlig klient ber om). */
  readonly own: string;
}

const WEB: Client = { id: "dev-po02-web", kind: "web_browser", own: "web" };
const IPHONE: Client = { id: "dev-po02-iphone", kind: "iphone", own: "mobile" };
const WATCH: Client = { id: "dev-po02-watch", kind: "watch", own: "watch" };
const VOICE: Client = { id: "dev-po02-voice", kind: "voice_gateway", own: "voice" };
const TELEGRAM: Client = { id: "dev-po02-telegram", kind: "telegram_gateway", own: "telegram" };
const LOW_TRUST: readonly Client[] = [WATCH, VOICE, TELEGRAM];
const STEP_UP_CLIENTS: readonly Client[] = [WEB, IPHONE];
const B_WEB: Client = { id: "dev-po02-b-web", kind: "web_browser", own: "web" };
const B_WATCH: Client = { id: "dev-po02-b-watch", kind: "watch", own: "watch" };
const STOP = "activate_kill_switch";
const REOPEN = "deactivate_kill_switch";
const REFUSED_CLAIM = { ok: false, reason: "channel_not_allowed_for_device_kind" };

describe(`${flow.id} step-up for klasse D og kanalbinding: observe mot enforce`, () => {
  let system: System;
  let apis: Record<Mode, ApiHandle>;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  /** Hver enhet mot hver api-prosess (samme nøkkel og identitet). */
  const devices = new Map<string, Record<Mode, OwnerDevice>>();
  /** Enhetenes egne grants per modus (kanalen enheten selv hører til). */
  const grants = new Map<string, Partial<Record<Mode, string>>>();
  /** Grants en lavtillitsflate fikk i `observe` ved å påstå `web`. */
  const claimed = new Map<string, string>();
  /** Antall klasse D-handlinger som faktisk ble utført (200): revisjonssporet skal ha nøyaktig like mange. */
  const performed: Record<string, number> = { [STOP]: 0, [REOPEN]: 0 };

  const device = (client: Client, mode: Mode): OwnerDevice => {
    const found = devices.get(client.id);
    if (found === undefined) throw new Error(`ukjent enhet: ${client.id}`);
    return found[mode];
  };
  const grantOf = (client: Client, mode: Mode): string => {
    const found = grants.get(client.id)?.[mode];
    if (found === undefined) throw new Error(`ingen grant: ${client.id}/${mode}`);
    return found;
  };
  /** `/executive/mutate` med en grant (standard: enhetens egen). Teller utførte handlinger. */
  const act = async (client: Client, mode: Mode, action: string, parameters: Record<string, unknown> = {}, grant?: string): Promise<HttpResult> => {
    const res = await device(client, mode).post("/executive/mutate", { grant_token: grant ?? grantOf(client, mode), action, parameters });
    if (res.status === 200) performed[action] = (performed[action] ?? 0) + 1;
    return res;
  };
  const killSwitchOn = async (): Promise<boolean> => (await system.rows.controlState("kill_switch")).length > 0;
  const auditOf = async (tenant: TenantSeed, type: string, deviceId?: string): Promise<Row[]> =>
    (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === type && (deviceId === undefined || r["device_id"] === deviceId));
  const stored = (tenant: TenantSeed, table: string, deviceId: string): Promise<Row[]> => system.rows.of(table, tenant.tenantId, { column: "device_id", value: deviceId });
  /** Antall rader en autorisasjon legger igjen når den lykkes: økt, grant og identitetsrader. */
  const footprint = async (tenant: TenantSeed): Promise<Record<string, number>> => ({
    sessions: await system.rows.count("sessions", tenant.tenantId),
    grants: await system.rows.count("session_grants", tenant.tenantId),
    issued: (await auditOf(tenant, "session_grant.issued")).length,
    resolved: (await auditOf(tenant, "identity.resolved")).length
  });
  /** En påstand som skal nektes: svaret (403 + fast årsak), aldri en grant. */
  const refusedClaim = async (client: Client, mode: Mode, channel: string): Promise<void> => {
    const out = await device(client, mode).tryAuthorize({ channel });
    if (out.ok) throw new Error(`${client.id} fikk en grant for ${channel} i ${mode}`);
    expect(out.status).toBe(403);
    expect(JSON.parse(out.text)).toEqual(REFUSED_CLAIM);
  };
  const claim = async (client: Client, mode: Mode, channel: string): Promise<string> => {
    const out = await device(client, mode).tryAuthorize({ channel });
    if (!out.ok) throw new Error(`${client.id} ble nektet ${channel} i ${mode}: ${out.status} ${out.text}`);
    return out.grant;
  };

  async function enroll(tenant: TenantSeed, client: Client): Promise<void> {
    const first = await OwnerDevice.enroll({ baseUrl: apis.observe.baseUrl, db: system.db, tenant, deviceId: client.id, kind: client.kind });
    devices.set(client.id, { observe: first, enforce: first.via(apis.enforce.baseUrl) });
  }

  beforeAll(async () => {
    system = await System.create({ label: "po02" });
    const observe = await system.startApi({ name: "api-observe", flags: { JARVIS_POLICY_AUDIT_SINK: "db" } });
    const enforce = await system.startApi({ name: "api-enforce", flags: { JARVIS_POLICY_AUDIT_SINK: "db", JARVIS_STEPUP_CHANNEL_BINDING: "enforce" } });
    apis = { observe, enforce };
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    for (const client of [WEB, IPHONE, WATCH, VOICE, TELEGRAM]) await enroll(owner, client);
    for (const client of [B_WEB, B_WATCH]) await enroll(tenantB, client);
    // Hver enhet ber om kanalen den selv hører til, hos begge prosessene (en ærlig klient): `observe` og `enforce` skal begge gi økt.
    for (const client of [WEB, IPHONE, WATCH, VOICE, TELEGRAM, B_WEB]) {
      const own: Partial<Record<Mode, string>> = {};
      for (const mode of MODES) own[mode] = await claim(client, mode, client.own);
      grants.set(client.id, own);
    }
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("oppstart: to api-prosesser mot samme database viser hver sin modus for eieren, enhetstypen er den billetten ga, og egen kanal gir signert økt i begge", async () => {
    for (const mode of MODES) {
      const status = await device(WEB, mode).post("/infra/status", { grant_token: grantOf(WEB, mode) });
      expect(status.status).toBe(200);
      expect((status.body as { stepup_binding?: unknown }).stepup_binding).toEqual({ mode, enforced: mode === "enforce", invalid_value: null, blocked: [], legacy_label_step_up_devices: 0 });
    }
    const enrolled = await system.rows.of("devices", owner.tenantId);
    for (const client of [WEB, IPHONE, WATCH, VOICE, TELEGRAM]) {
      expect(enrolled.find((r) => r["device_id"] === client.id), client.id).toMatchObject({ device_kind: client.kind, device_kind_source: "enrollment_ticket" });
      const own = await stored(owner, "session_grants", client.id);
      expect(own.map((r) => [r["channel"], r["auth_strength"]]), `${client.id}: grants i begge prosessene`).toEqual([[client.own, "signed"], [client.own, "signed"]]);
    }
    expect(await killSwitchOn()).toBe(false);
  });

  flow.step("klasse D: å stanse virker fra alle flater, å åpne igjen nektes lavtillitsflater (step-up) og endrer ikke tilstanden; web og iPhone åpner, i begge moduser", async () => {
    for (const mode of MODES) {
      for (const low of LOW_TRUST) {
        expect(await killSwitchOn(), `${mode}/${low.kind}: starter åpen`).toBe(false);
        const stop = await act(low, mode, STOP, { reason: `sys-po02 ${low.kind}` });
        expect(stop.status, `${mode}/${low.kind}: å stanse er unntatt step-up`).toBe(200);
        const [row] = await system.rows.controlState("kill_switch");
        expect(row).toMatchObject({ control_target: "GLOBAL", reason: `sys-po02 ${low.kind}`, actor_person_id: owner.personId });
        const reopen = await act(low, mode, REOPEN);
        expect(reopen.status, `${mode}/${low.kind}: å åpne igjen krever step-up`).toBe(403);
        expect(reopen.body).toEqual({ error: "step_up_required", reason: `step_up_required:channel_${low.own}_not_allowed` });
        expect(await killSwitchOn(), `${mode}/${low.kind}: det nektede forsøket endret ikke tilstanden`).toBe(true);
        expect((await system.rows.controlState("kill_switch"))[0]).toMatchObject({ reason: `sys-po02 ${low.kind}` });
        expect((await act(WEB, mode, REOPEN)).status).toBe(200);
        expect(await killSwitchOn()).toBe(false);
      }
      for (const opener of STEP_UP_CLIENTS) {
        expect((await act(WEB, mode, STOP, { reason: `sys-po02 ${opener.kind}` })).status).toBe(200);
        expect(await killSwitchOn()).toBe(true);
        const open = await act(opener, mode, REOPEN);
        expect(open.status, `${mode}/${opener.kind}: signert økt fra en eierkanal passerer step-up`).toBe(200);
        expect(open.body).toMatchObject({ ok: true, data: { kill_switch: { active: false } } });
        expect(await killSwitchOn(), `${mode}/${opener.kind}: kill switch er åpnet`).toBe(false);
      }
    }
  });

  flow.step("observe (standard): kanalpåstanden gir økt og står bare i revisjonssporet («ville nektet»); effekten er at økten passerer step-up", async () => {
    for (const low of LOW_TRUST) {
      const grant = await claim(low, "observe", "web");
      claimed.set(low.id, grant);
      const issued = (await stored(owner, "session_grants", low.id)).filter((r) => r["channel"] === "web");
      expect(issued.map((r) => r["auth_strength"]), `${low.id}: grant med påstått kanal`).toEqual(["signed"]);
      expect((await act(low, "observe", STOP, { reason: `sys-po02 påstand ${low.kind}` }, grant)).status).toBe(200);
      const open = await act(low, "observe", REOPEN, {}, grant);
      expect(open.status, `${low.kind}: observe nekter ikke`).toBe(200);
      expect(await killSwitchOn()).toBe(false);
    }
    const would = await auditOf(owner, "identity.channel_binding_would_deny");
    expect(would.map((r) => [r["device_id"], r["decision"], r["reason"], r["payload"]])).toEqual(
      LOW_TRUST.map((low) => [low.id, "ALLOW", "channel_not_allowed_for_device_kind", { mode: "observe", channel: "web", device_kind: low.kind }])
    );
    expect(await auditOf(owner, "identity.denied")).toEqual([]);
  });

  flow.negative("enforce: samme kanalpåstand nektes ved /session/authorize uten økt eller grant og med revisjonsrad; tabellen nekter ikke mer enn nødvendig", async () => {
    const before = await footprint(owner);
    for (const low of LOW_TRUST) await refusedClaim(low, "enforce", "web");
    expect(await footprint(owner), "et nektet forsøk legger ingen økt, grant eller identitetsrad igjen").toEqual(before);
    const denied = await auditOf(owner, "identity.denied");
    expect(denied.map((r) => [r["device_id"], r["decision"], r["reason"], r["payload"], r["session_id"]])).toEqual(
      LOW_TRUST.map((low) => [low.id, "DENY", "channel_not_allowed_for_device_kind", { mode: "enforce", channel: "web", device_kind: low.kind }, null])
    );
    // Enforce følger tabellen enhetstype -> kanal, ikke «alle eierkanaler»: nettleseren kan fortsatt snakke (voice), men ikke utgi seg for mobile, og iPhone ikke for web.
    expect(await claim(WEB, "enforce", "voice")).toMatch(/^grt_/);
    await refusedClaim(WEB, "enforce", "mobile");
    await refusedClaim(IPHONE, "enforce", "web");
    expect(await claim(IPHONE, "enforce", "mobile")).toMatch(/^grt_/);
  });

  flow.negative("et grant utstedt i observe er ikke lenger gyldig hos enforce (kanalen sjekkes mot enhetstypen også ved bruk), mens observe fortsatt godtar det", async () => {
    const grant = claimed.get(WATCH.id);
    if (grant === undefined) throw new Error("ingen påstått grant fra observe-steget");
    expect((await act(WEB, "observe", STOP, { reason: "sys-po02 gjenbruk" })).status).toBe(200);
    const reuse = await act(WATCH, "enforce", REOPEN, {}, grant);
    expect(reuse.status).toBe(403);
    expect(reuse.body).toEqual({ error: "identity_denied", reason: "channel_not_allowed_for_device_kind" });
    expect(await killSwitchOn(), "enforce nektet, tilstanden er uendret").toBe(true);
    expect((await auditOf(owner, "session_grant.denied", WATCH.id)).map((r) => [r["decision"], r["reason"]])).toEqual([["DENY", "channel_not_allowed_for_device_kind"]]);
    const sameOnObserve = await act(WATCH, "observe", REOPEN, {}, grant);
    expect(sameOnObserve.status, "samme grant, observe-prosessen: godtatt").toBe(200);
    expect(await killSwitchOn()).toBe(false);
  });

  flow.tenantProbe("tenant b: gyldig signert web-økt kan verken stanse eller åpne eierens kill switch, og b sine rader er isolert fra eierens", async () => {
    const b = (action: string, parameters: Record<string, unknown> = {}): Promise<HttpResult> => act(B_WEB, "enforce", action, parameters);
    const stopB = await b(STOP, { reason: "sys-po02 b" });
    expect(stopB.status).toBe(403);
    expect(stopB.body).toEqual({ error: "tool_denied", reason: "class_d_missing_approval" });
    expect(await killSwitchOn(), "b stanset ikke eierens system").toBe(false);
    expect((await act(WEB, "enforce", STOP, { reason: "sys-po02 eier" })).status).toBe(200);
    const reopenB = await b(REOPEN);
    expect(reopenB.status).toBe(403);
    expect(reopenB.body).toEqual({ error: "tool_denied", reason: "class_d_missing_approval" });
    expect((await system.rows.controlState("kill_switch"))[0], "b åpnet ikke eierens kill switch").toMatchObject({ reason: "sys-po02 eier", actor_person_id: owner.personId });
    expect((await act(WEB, "enforce", REOPEN)).status).toBe(200);
    // b sin lavtillitsflate får heller ikke påstå web i enforce.
    await refusedClaim(B_WATCH, "enforce", "web");

    await until("b sine policy-rader", async () => (await system.rows.policyDecisions(tenantB.tenantId)).length >= 2, 20_000, 200);
    const policyB = await system.rows.policyDecisions(tenantB.tenantId);
    expect(policyB.map((r) => [r["tool_id"], r["action"], r["decision"], r["reason"], r["capability_class"], r["person_id"]]).sort()).toEqual(
      [["executive", REOPEN, "DENY", "class_d_missing_approval", "D", tenantB.personId], ["executive", STOP, "DENY", "class_d_missing_approval", "D", tenantB.personId]].sort()
    );
    expect((await auditOf(tenantB, "tool.denied")).map((r) => [r["decision"], r["reason"]])).toEqual([["DENY", "class_d_missing_approval"], ["DENY", "class_d_missing_approval"]]);
    expect((await auditOf(tenantB, "identity.denied", B_WATCH.id)).map((r) => r["payload"])).toEqual([{ mode: "enforce", channel: "web", device_kind: "watch" }]);
    expect(await auditOf(tenantB, "tool.executed"), "b utførte ingenting").toEqual([]);
    expect(await auditOf(owner, "tool.denied"), "eierens revisjonsspor har ingen av b sine avslag").toEqual([]);
    expect((await system.rows.audit(owner.tenantId)).some((r) => r["person_id"] === tenantB.personId || r["device_id"] === B_WEB.id || r["device_id"] === B_WATCH.id)).toBe(false);
    for (const table of ["audit_events", "policy_decisions", "session_grants", "sessions", "devices"]) {
      expect((await system.rows.visibleTo(owner.tenantId, table)).some((r) => r["tenant_id"] !== owner.tenantId), `${table} sett som eier`).toBe(false);
      expect((await system.rows.visibleTo(tenantB.tenantId, table)).some((r) => r["tenant_id"] !== tenantB.tenantId), `${table} sett som b`).toBe(false);
    }
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events", "policy_decisions", "session_grants", "sessions", "devices"]));
    expect(await killSwitchOn()).toBe(false);
  });

  flow.step("revisjon: hver utførte klasse D-handling har policy- og revisjonsrader, og nektede forsøk har ingen utførelse", async () => {
    // Hver vellykket kall gir to avgjørelser og to utførelser (`executive.*` og den nøstede `owner_controls.*`); nektede forsøk (step-up, kanalbinding, ikke-eier) gir ingen.
    const total = (performed[STOP] ?? 0) + (performed[REOPEN] ?? 0);
    expect(total).toBeGreaterThanOrEqual(30);
    await until("policy-radene er skrevet", async () => (await system.rows.policyDecisions(owner.tenantId)).length >= total * 2, 30_000, 200);
    const policy = await system.rows.policyDecisions(owner.tenantId);
    expect(policy).toHaveLength(total * 2);
    for (const row of policy) expect(row).toMatchObject({ decision: "ALLOW", reason: "class_d_sovereign_authority", capability_class: "D", person_id: owner.personId });
    for (const tool of ["executive", "owner_controls"]) {
      for (const action of [STOP, REOPEN]) {
        expect(policy.filter((r) => r["tool_id"] === tool && r["action"] === action), `${tool}.${action}`).toHaveLength(performed[action] ?? -1);
      }
    }
    const executed = await auditOf(owner, "tool.executed");
    expect(executed).toHaveLength(total * 2);
    const decisionIds = new Set(policy.map((r) => r["decision_id"]));
    for (const row of executed) expect(decisionIds.has((row["payload"] as { policy_decision_id?: string }).policy_decision_id), "hver utførelse peker på sin policy-avgjørelse").toBe(true);
    expect(await auditOf(owner, "tool.denied"), "ingen nektet forsøk nådde verktøylaget").toEqual([]);
    expect(await killSwitchOn()).toBe(false);
  });

  flow.step("sluttkontroll: ingen oppstartsfeil, ingen uventet utgående trafikk og ingen hemmeligheter i prosessloggene", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
