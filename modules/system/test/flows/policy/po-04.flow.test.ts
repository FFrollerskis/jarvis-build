import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, unsettledSchedulerRows, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";
import { LEDGER_EXECUTED_AT_TOKEN_SQL, ledgerStateTag } from "../../../../tool-gateway/src/ledger-reconcile.ts";

/**
 * PO-04: idempotensnøkler og avstemming av et ukjent utfall, gjennom den ekte api-prosessen mot ekte Postgres (RLS).
 *
 * To skriveveier: kommunikasjonsruten `/comms/action` (leverandør: Slack-faken; uten nøkkel avviser ruten sendingen) og eksperimentruten
 * `/growth/experiments` (Jarvis-eid tilstand, der gatewayens avtrykkskontroll avgjør: samme nøkkel til en annen forespørsel avvises i `enforce`).
 * Krasjet (SIGKILL) skjer etter at Slack har tatt imot meldingen og før svaret når fram: journalraden står `reserved`. Sveipet kaller aldri
 * leverandøren; det flytter raden til `unknown_outcome`, og eieren avgjør den etter en sjekk hos leverandøren - med tilstandsmerkelappen køen ga (WP-LEDGERH1):
 * en merkelapp fra en eldre utgave av raden avvises uten å endre noe.
 *
 * TID: sveipet tar bare rader eldre enn levetiden (standard 60 min, databasegulv 10 min), så flyten aldrer raden ved å sette `executed_at` tilbake
 * (som databaseadministrator): først 30 minutter (over gulvet, under levetiden - sveipet skal la den stå), deretter to timer. Hver gang slettes dagens
 * ferdigmerking av sveipejobben slik at api-ets neste tikk (60 s) kjører den. Alle andre daglige jobber står markert kjørt (`settleDailySchedulers`).
 */
const flow = defineFlow("PO-04");

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const SLACK_TOKEN = `sys-sl-${hex(12)}`;
const PEPPER = `sys-pepper-${hex(24)}`;
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(44_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));
const SLACK_TEAM = "T0SYSPO0401";
const CHANNEL_A = "C0SYSPO04A1";
const CHANNEL_B = "C0SYSPO04B1";
/** Forutsetningen for eksperimentruten: et eksperiment i eierens rom (ruten kan ikke opprette ett, kun chatten). */
const EXPERIMENT_ID = "grw-ex-sys-po04";
const SWEEP_JOB = "tool-ledger-reconcile";
const key = (name: string): string => `sys-po04-${name}-${hex(6)}`;
const message = (recipient: string, text: string): Record<string, unknown> =>
  ({ channel: "slack", account_ref: SLACK_TEAM, recipient, purpose: "transactional", purpose_basis: "existing_customer_relationship", text });

interface Sent {
  readonly ok: boolean;
  readonly external_id?: string;
  readonly deduplicated: boolean;
}

describe(`${flow.id} idempotensnøkkel: avvist uten nøkkel, samme resultat ved gjentakelse, avstemming av ukjent utfall`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  let bWeb: OwnerDevice;
  const sendKey = key("send");
  const lostKey = key("tapt");
  const variantKey = key("variant");
  const sendText = `Møtet er flyttet. sys-po04-a-${hex(4)}`;
  const lostText = `Pakken er sendt. sys-po04-b-${hex(4)}`;
  /** Ledger-nøkkelen til den tapte sendingen (kommunikasjonslaget skoper eierens nøkkel), slik eierens kø oppgir den. */
  let lostLedgerKey = "";

  const act = (device: OwnerDevice, action: string, parameters: Record<string, unknown>, idempotencyKey?: string): Promise<HttpResult> =>
    device.post("/comms/action", { grant_token: device.grantToken, action, parameters, ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }) });
  const addVariant = (device: OwnerDevice, label: string, idempotencyKey: string): Promise<HttpResult> =>
    device.post("/growth/experiments", {
      grant_token: device.grantToken, action: "add_experiment_variant",
      parameters: { experiment_id: EXPERIMENT_ID, variant_key: "kontroll", label, variant_kind: "creative" }, idempotency_key: idempotencyKey
    });
  const queue = (device: OwnerDevice): Promise<HttpResult> => device.post("/tool-ledger/queue", { grant_token: device.grantToken });
  const resolve = (device: OwnerDevice, ledgerKey: string, stateTag: string): Promise<HttpResult> =>
    device.post("/tool-ledger/resolve", { grant_token: device.grantToken, idempotency_key: ledgerKey, resolution: "executed", provider_checked: true, note: "sjekket hos leverandoeren (sys-fake)", state_tag: stateTag });
  /** Velformet merkelapp eieren aldri har fått. */
  const UNSEEN_TAG = "0".repeat(32);
  /** Radens EKTE merkelapp, regnet som køen gjør det. En ung rad står ikke i køen, så eieren får den ikke: testen må regne den ut for å bevise at gulvet (10 min) holder også med riktig merkelapp. */
  const realTagOf = async (ledgerKey: string): Promise<string> => {
    const row = (await system.db.adminPool.query<{ status: string; postcondition_reason: string | null; executed_at_token: string }>(
      `SELECT status, postcondition_reason, ${LEDGER_EXECUTED_AT_TOKEN_SQL} AS executed_at_token FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2`, [owner.tenantId, ledgerKey]
    )).rows[0]!;
    return ledgerStateTag({ idempotency_key: ledgerKey, ...row });
  };
  const tagFromQueue = async (): Promise<string> => {
    const listed = await queue(web);
    expect(listed.status, listed.text).toBe(200);
    const entries = (listed.body as { data: { entries: Array<{ idempotency_key: string; state_tag: string }> } }).data.entries;
    const found = entries.find((entry) => entry.idempotency_key === lostLedgerKey);
    expect(found?.state_tag).toMatch(/^[0-9a-f]{32}$/);
    return found!.state_tag;
  };
  const ledger = (): Promise<Row[]> => system.rows.of("tool_executions", owner.tenantId);
  const ledgerRow = async (ledgerKey: string): Promise<Row> => {
    const rows = await system.rows.of("tool_executions", owner.tenantId, { column: "idempotency_key", value: ledgerKey });
    expect(rows, ledgerKey).toHaveLength(1);
    return rows[0] as Row;
  };
  const variants = (): Promise<Row[]> => system.rows.of("marketing_experiment_variants", owner.tenantId);
  const journal = (): Promise<Row[]> => system.rows.of("comms_outbound_log", owner.tenantId);
  const audit = async (type: string, toolId?: string): Promise<Row[]> =>
    (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === type && (toolId === undefined || r["tool_id"] === toolId));
  const posted = (): string[] => system.vendors.slack.posted.map((m) => m.channel);

  beforeAll(async () => {
    system = await System.create({ label: "po04" });
    for (const [name, value] of [["slack_token", SLACK_TOKEN], ["comms_pepper", PEPPER], ["telegram_token", TELEGRAM_TOKEN]] as const) system.scanner.addCanary(name, value);
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_TOOL_REQUEST_DIGEST: "enforce",
        JARVIS_TOOL_LEDGER_RECONCILE: "on",
        JARVIS_TOOL_LEDGER_RECONCILE_HOUR: "0",
        JARVIS_GROWTH_EXPERIMENTS: "on",
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_COMMS_OUTBOUND: "on",
        JARVIS_COMMS_CHANNELS: "slack",
        JARVIS_COMMS_QUIET_HOURS: "off",
        JARVIS_COMMS_CONTENT_PEPPER: PEPPER,
        JARVIS_SLACK_BOT_TOKEN: SLACK_TOKEN,
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID,
        JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po04-web", kind: "web_browser" });
    bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-po04-b-web", kind: "web_browser" });
    for (const device of [web, bWeb]) await device.authorize({ channel: "web" });
    await system.db.adminPool.query(
      "INSERT INTO marketing_experiments (experiment_id, tenant_id, memory_space_id, name) VALUES ($1, $2, 'personal', 'sys-po04-eksperiment')", [EXPERIMENT_ID, owner.tenantId]
    );
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.negative("en utgående melding uten idempotensnøkkel avvises; ingenting utføres, reserveres eller journalføres", async () => {
    const account = await act(web, "authorize_account", { channel: "slack", account_ref: SLACK_TEAM, provider: "slack" });
    expect(account.status, account.text).toBe(200);
    const before = (await ledger()).length;
    for (const idempotencyKey of [undefined, "kort", " ".repeat(12)]) {
      const send = await act(web, "send", message(CHANNEL_A, sendText), idempotencyKey);
      expect(send.status, send.text).toBe(400);
      expect(send.body).toMatchObject({ error: "malformed_request", reason: "idempotency_key_required" });
    }
    expect((await ledger()).length).toBe(before);
    expect(await journal()).toEqual([]);
    expect(system.vendors.slack.methods).toEqual([]);
  }, 60_000);

  flow.step("samme nøkkel gir det lagrede resultatet uten nytt leverandørkall og uten en ny rad", async () => {
    const first = await act(web, "send", message(CHANNEL_A, sendText), sendKey);
    expect(first.status, first.text).toBe(200);
    const sent = first.body as Sent;
    expect(sent.deduplicated).toBe(false);
    expect(sent.external_id).toBe(system.vendors.slack.posted[0]?.ts);
    const again = await act(web, "send", message(CHANNEL_A, sendText), sendKey);
    expect(again.status, again.text).toBe(200);
    expect(again.body).toMatchObject({ ok: true, deduplicated: true, external_id: sent.external_id });
    expect(posted()).toEqual([CHANNEL_A]);
    const sendRows = (await ledger()).filter((r) => r["tool_id"] === "comms" && r["action"] === "send");
    expect(sendRows.map((r) => [r["status"], r["external_id"]])).toEqual([["succeeded", sent.external_id]]);
    expect(sendRows[0]?.["request_digest"]).toEqual(expect.stringMatching(/\S{16,}/));
    expect(await journal()).toHaveLength(1);
    expect(await audit("tool.deduplicated", "comms")).toHaveLength(1);

    const added = await addVariant(web, "Kontroll A", variantKey);
    expect(added.status, added.text).toBe(200);
    const variantId = (added.body as { data: { variant_id: string } }).data.variant_id;
    const repeated = await addVariant(web, "Kontroll A", variantKey);
    expect(repeated.status, repeated.text).toBe(200);
    // Uten avtrykkskontrollen ville en ny variant blitt avvist av (experiment, variant_key)-unikheten; her svarer ledgeren før transporten.
    expect(repeated.body).toMatchObject({ ok: true });
    expect((await variants()).map((r) => r["variant_id"])).toEqual([variantId]);
    expect(await ledgerRow(variantKey)).toMatchObject({ status: "succeeded", tool_id: "growth", action: "add_experiment_variant", external_id: variantId });
    expect((await audit("tool.deduplicated", "growth")).map((r) => (r["payload"] as { external_id: string }).external_id)).toEqual([variantId]);
  }, 90_000);

  flow.negative("samme nøkkel til en annen forespørsel avvises, både i gatewayen og i kommunikasjonsjournalen, uten ny effekt", async () => {
    const other = await addVariant(web, "Et helt annet navn", variantKey);
    expect(other.status, other.text).toBe(200);
    expect(other.body).toMatchObject({ ok: false, reason: "idempotency_key_reuse_mismatch" });
    expect((await variants()).map((r) => r["label"])).toEqual(["Kontroll A"]);
    const mismatch = await audit("tool.idempotency_key_reuse_mismatch", "growth");
    expect(mismatch.map((r) => [r["action"], r["decision"]])).toEqual([["add_experiment_variant", "DENY"]]);

    const collision = await act(web, "send", message(CHANNEL_A, `${sendText} og litt til`), sendKey);
    expect(collision.status, collision.text).toBe(400);
    expect(collision.body).toMatchObject({ error: "malformed_request", reason: "idempotency_key_collision" });
    expect(posted()).toEqual([CHANNEL_A]);
    expect(await journal()).toHaveLength(1);
  }, 60_000);

  flow.step("api-prosessen dør etter at leverandøren har tatt imot: utfallet er ukjent, samme nøkkel utfører aldri på nytt og en ung rad kan ikke avgjøres", async () => {
    system.vendors.slack.holdNextPost(30_000);
    const inflight = act(web, "send", message(CHANNEL_B, lostText), lostKey).then((r) => `svar ${r.status}`, () => "brutt forbindelse");
    await until("meldingen er tatt imot hos Slack", () => (posted().includes(CHANNEL_B) ? true : undefined), 30_000, 50);
    const proc = api.proc;
    process.kill(proc.pid as number, "SIGKILL");
    expect(await proc.waitForExit(15_000)).toEqual({ code: null, signal: "SIGKILL" });
    expect(await inflight).toBe("brutt forbindelse");
    expect(await system.startupFailures()).toEqual([`${proc.spec.name}: process_exited_unexpectedly code=null signal=SIGKILL`]);
    system.allowProcessExit(proc.spec.name, "flyten dreper api-prosessen midt i et leverandørkall for å skape et ukjent utfall");

    const reserved = (await ledger()).filter((r) => r["status"] === "reserved");
    expect(reserved).toMatchObject([{ tool_id: "comms", action: "send", external_id: null }]);
    lostLedgerKey = reserved[0]?.["idempotency_key"] as string;
    expect(lostLedgerKey).toContain(lostKey);
    expect((await journal()).map((r) => r["status"]).sort()).toEqual(["requested", "sent"]);

    await proc.restart();
    await web.authorize({ channel: "web" });
    const retry = await act(web, "send", message(CHANNEL_B, lostText), lostKey);
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body).toMatchObject({ error: "outcome_unconfirmed", reason: "execution_in_flight_or_outcome_unknown" });
    // Gulvet: selv med radens riktige merkelapp kan en ung `reserved`-rad ikke avgjøres (kallet kan fortsatt pågå).
    const tooEarly = await resolve(web, lostLedgerKey, await realTagOf(lostLedgerKey));
    expect(tooEarly.status, tooEarly.text).toBe(409);
    expect(tooEarly.body).toMatchObject({ error: "ledger_resolve_too_early", ledger_status: "reserved" });
    // En merkelapp eieren aldri har fått avvises for seg, før aldersgulvet, uten å røre raden.
    const unseen = await resolve(web, lostLedgerKey, UNSEEN_TAG);
    expect(unseen.status, unseen.text).toBe(409);
    expect(unseen.body).toMatchObject({ error: "ledger_state_changed", ledger_status: "reserved" });
    expect(await ledgerRow(lostLedgerKey)).toMatchObject({ status: "reserved", resolution: null, resolved_by: null });
    const young = await queue(web);
    expect(young.status, young.text).toBe(200);
    expect(young.body).toMatchObject({ ok: true, data: { total: 0, entries: [] } });
    expect(posted()).toEqual([CHANNEL_A, CHANNEL_B]);
  }, 180_000);

  flow.step("avstemmingssveipet lar en rad yngre enn levetiden stå; den gamle merkes unknown_outcome uten leverandørkall og står i eierens kø", async () => {
    const before = system.vendors.slack.methods.length;
    const age = async (interval: string): Promise<void> => {
      const aged = await system.db.adminPool.query(
        "UPDATE tool_executions SET executed_at = now() - $3::interval WHERE tenant_id = $1 AND idempotency_key = $2 AND status = 'reserved'", [owner.tenantId, lostLedgerKey, interval]
      );
      expect(aged.rowCount).toBe(1);
    };
    /** Ett helt sveip: `completed_at` settes først når jobben er ferdig. */
    const sweepOnce = async (): Promise<void> => {
      await system.db.adminPool.query("DELETE FROM scheduler_state WHERE job_name = $1", [SWEEP_JOB]);
      await until("sveipet har kjørt ferdig", async () =>
        ((await system.db.adminPool.query("SELECT 1 FROM scheduler_state WHERE job_name = $1 AND completed_at IS NOT NULL", [SWEEP_JOB])).rowCount === 1 ? true : undefined), 100_000, 1_000);
    };

    // Eldre enn databasegulvet (10 min), yngre enn levetiden (60 min): bare sveipets eget aldersfilter holder raden igjen.
    await age("30 minutes");
    await sweepOnce();
    expect(await ledgerRow(lostLedgerKey)).toMatchObject({ status: "reserved", status_before_reconcile: null, reconciled_at: null });
    expect(await audit("tool.ledger_reconciled")).toEqual([]);

    await age("2 hours");
    await sweepOnce();
    const row = await ledgerRow(lostLedgerKey);
    expect(row).toMatchObject({ status: "unknown_outcome", status_before_reconcile: "reserved", external_id: null, resolution: null });
    expect(row["reconciled_at"]).toBeInstanceOf(Date);
    expect(row["reconcile_basis"]).toEqual(expect.stringMatching(/^[a-z][a-z0-9_:.-]{0,79}$/));
    expect(await audit("tool.ledger_reconciled", "comms")).toHaveLength(1);
    // Bare den gamle, uavklarte raden ble flyttet: de avsluttede (bl.a. eiervarselet for klasse D) står urørt.
    expect((await ledger()).map((r) => `${String(r["tool_id"])}.${String(r["action"])}:${String(r["status"])}`).sort()).toEqual([
      "comms.authorize_account:succeeded", "comms.send:succeeded", "comms.send:unknown_outcome", "growth.add_experiment_variant:succeeded", "telegram.notify:succeeded"
    ]);
    expect(system.vendors.slack.methods.length).toBe(before);

    const open = await queue(web);
    expect(open.status, open.text).toBe(200);
    expect(open.body).toMatchObject({
      ok: true,
      data: { total: 1, entries: [{ idempotency_key: lostLedgerKey, tool_id: "comms", action: "send", capability_class: "D", step_up_required: true, status: "unknown_outcome", status_before_reconcile: "reserved", external_id: null }] }
    });
    // Et ukjent utfall utføres aldri automatisk på nytt, heller ikke etter avstemmingen.
    const retry = await act(web, "send", message(CHANNEL_B, lostText), lostKey);
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body).toMatchObject({ error: "outcome_unconfirmed", reason: "execution_in_flight_or_outcome_unknown" });
    expect(posted()).toEqual([CHANNEL_A, CHANNEL_B]);
  }, 300_000);

  flow.tenantProbe("tenant b får verken se køen, avgjøre eierens rad eller bruke eierens nøkkel, og ser ingen rad av eierens", async () => {
    for (const res of [await queue(bWeb), await resolve(bWeb, lostLedgerKey, UNSEEN_TAG), await addVariant(bWeb, "Kontroll A", variantKey), await act(bWeb, "send", message(CHANNEL_B, lostText), lostKey)]) {
      expect(res.status, res.text).toBe(403);
      expect(res.body).toMatchObject({ error: "owner_required" });
    }
    expect(await ledgerRow(lostLedgerKey)).toMatchObject({ status: "unknown_outcome", resolution: null, resolved_by: null });
    expect(await variants()).toHaveLength(1);
    expect(posted()).toEqual([CHANNEL_A, CHANNEL_B]);
    expect((await system.rows.visibleTo(owner.tenantId, "tool_executions")).length).toBeGreaterThan(0);
    expect(await system.rows.visibleTo(tenantB.tenantId, "tool_executions")).toEqual([]);
    expect(await system.rows.of("tool_executions", tenantB.tenantId)).toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events"]));
  }, 60_000);

  flow.step("eieren avgjør raden etter sjekk hos leverandøren; en merkelapp fra en eldre utgave avvises uten endring; samme nøkkel gir da det lagrede resultatet uten nytt kall", async () => {
    // Raden endrer seg etter at eieren har lest køen (her: et annet tidspunkt, ett mikrosekund): den gamle merkelappen gjelder ikke lenger.
    const seen = await tagFromQueue();
    await system.db.adminPool.query("UPDATE tool_executions SET executed_at = executed_at - interval '1 microsecond' WHERE tenant_id = $1 AND idempotency_key = $2", [owner.tenantId, lostLedgerKey]);
    const stale = await resolve(web, lostLedgerKey, seen);
    expect(stale.status, stale.text).toBe(409);
    expect(stale.body).toMatchObject({ error: "ledger_state_changed", ledger_status: "unknown_outcome" });
    expect(await ledgerRow(lostLedgerKey)).toMatchObject({ status: "unknown_outcome", resolution: null, resolved_by: null });
    expect(await audit("tool.ledger_resolved", "comms")).toEqual([]);
    expect((await audit("tool.ledger_resolve_rejected", "comms")).map((r) => r["decision"])).toEqual(["DENY", "DENY"]);
    const done = await resolve(web, lostLedgerKey, await tagFromQueue());
    expect(done.status, done.text).toBe(200);
    expect(done.body).toMatchObject({ ok: true, data: { idempotency_key: lostLedgerKey, from_status: "unknown_outcome", to_status: "succeeded", resolution: "executed", capability_class: "D" } });
    expect(await ledgerRow(lostLedgerKey)).toMatchObject({ status: "succeeded", resolution: "executed", resolved_by: owner.personId });
    expect(await audit("tool.ledger_resolved", "comms")).toHaveLength(1);

    const replay = await act(web, "send", message(CHANNEL_B, lostText), lostKey);
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body).toMatchObject({ ok: true, deduplicated: true });
    await sleep(1_000);
    expect(posted()).toEqual([CHANNEL_A, CHANNEL_B]);
    expect((await queue(web)).body).toMatchObject({ data: { total: 0 } });

    // Alle daglige jobber utenom sveipet er flytens egne ferdigmerkinger; sveipet er det eneste api-et selv har kjørt.
    expect((await unsettledSchedulerRows(system.db.adminPool)).map((r) => r.job_name)).toEqual([SWEEP_JOB]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 120_000);
});
