import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * FI-03: leverandørsynk -> avstemming -> avvik -> varsel til eierens Telegram, som de planlagte jobbene i en ekte api-prosess mot FakeWorld (Stripe, Telegram) og
 * ekte Postgres. Virksomhet A har en innsendt betaling leverandøren oppgir med et annet beløp, virksomhet B en som stemmer. Virksomhetenes innsendinger er sådd (ingen HTTP-vei sender
 * inn betalinger for en virksomhets-tenant); eierens egen betaling (persontenanten) opprettes og sendes inn av eieren selv på `/finance/actions` (`JARVIS_FINANCE_OWNER_PAYMENTS=on`) og tas av de samme jobbene. Klokken styres
 * med `..._HOUR=0` og en slettet `scheduler_state`-rad per jobb; tidtakeren fyres med `fireIntervals` og ventetiden etter en feilet kjøring kortes ved å flytte `retry_after`.
 *
 * Ikke bevist her: synkene mot Vipps, Neonomics og Wallester (ingen leverandør-fake).
 */
const flow = defineFlow("FI-03");

const TICK_MS = 60_000;
const SYNC = "stripe-payment-sync";
const SPEND = "finance-spend-integrity-sweep";
const RECONCILE = "finance-reconcile-sweep";

interface Submitted {
  readonly intentId: string;
  readonly providerRef: string;
}

describe(`${flow.id} avstemming og utgiftsintegritet: planlagte jobber finner avvik og varsler eieren på Telegram, også etter en feilet levering`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let device: OwnerDevice;
  let grant: string;
  let chatId: string;
  const bizA = "tenant-sys-fi03-a";
  const bizB = "tenant-sys-fi03-b";
  let mismatch: Submitted;
  let agreeing: Submitted;
  let pending: Submitted;

  const sql = (text: string, values: unknown[] = []) => system.db.adminPool.query(text, values);
  const addBusiness = async (tenantId: string): Promise<void> => {
    await sql("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenantId]);
    await sql("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenantId}`, tenantId]);
  };
  /** En innsendt betaling: leverandøren har en PaymentIntent med `providerAmountOre` og `status`, Jarvis har raden `provider_acknowledged` med referansen. */
  const submitted = async (tenantId: string, label: string, amountOre: number, providerAmountOre: number, status = "succeeded"): Promise<Submitted> => {
    const intentId = `fin-pi-sys-fi03-${label}`;
    const fake = system.vendors.stripe.createIntent({ idempotencyKey: intentId, amount: providerAmountOre, currency: "nok", metadata: { payment_intent_id: intentId } }, "");
    system.vendors.stripe.setIntentState(fake.id, { status });
    await sql(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, state, purpose, amount_ore, currency, vendor_name, account_code, provider, provider_ref, owner_person_id, submitted_at)
       VALUES ($1, $2, $3, 'provider_acknowledged', 'sys-fi03', $4, 'NOK', 'Syntetisk mottaker', '6540', 'stripe', $5, $6, now())`,
      [intentId, tenantId, `idem-${intentId}`, amountOre, fake.id, owner.personId]
    );
    return { intentId, providerRef: fake.id };
  };
  const intentRows = async (tenantId: string): Promise<Array<[string, unknown, string | null]>> =>
    (await system.rows.of("payment_intents", tenantId))
      .map((r): [string, unknown, string | null] => [String(r["payment_intent_id"]), r["state"], r["provider_reported_amount_ore"] === null ? null : String(r["provider_reported_amount_ore"])])
      .sort((a, b) => a[0].localeCompare(b[0]));
  const providerReads = (): string[] => system.world.requests("stripe").filter((r) => r.method === "GET").map((r) => r.path).sort();
  const alerts = () => system.vendors.telegram.sent.filter((s) => s.text.startsWith("Finansavstemming ("));
  const jobRow = async (job: string): Promise<Row | undefined> => (await sql("SELECT * FROM scheduler_state WHERE job_name = $1", [job])).rows[0] as Row | undefined;
  const fire = async (): Promise<void> => {
    const fired = await api.proc.fireIntervals(TICK_MS);
    expect(fired.errors).toBe(0);
    expect(fired.fired).toBeGreaterThan(0);
  };
  /** Kjører én planlagt jobb (som en ny dag) og venter til tidsplanleggeren har bokført utfallet. */
  const runJob = async (job: string): Promise<Row> => {
    await sql("DELETE FROM scheduler_state WHERE job_name = $1", [job]);
    await fire();
    return until(`fi03_${job}`, async () => {
      const row = await jobRow(job);
      return row !== undefined && (row["completed_at"] !== null || row["retry_after"] !== null) ? row : undefined;
    }, 30_000, 200);
  };
  const completedNormally = (row: Row): void => {
    expect([row["completed_at"] !== null, row["last_error"], row["retry_after"]]).toEqual([true, null, null]);
  };
  const findings = async (tenantId: string): Promise<Array<[unknown, unknown, unknown, unknown]>> =>
    (await system.rows.of("finance_reconciliation_findings", tenantId)).map((r) => [r["kind"], r["severity"], r["status"], r["subject_id"]]);
  const runs = async (tenantId: string): Promise<Row[]> =>
    (await system.rows.of("finance_reconciliation_runs", tenantId)).sort((a, b) => new Date(a["started_at"] as string).getTime() - new Date(b["started_at"] as string).getTime());
  const seenByRuntime = (tenantId: string, table: string): Promise<Row[]> =>
    system.db.asTenant(tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'business', true)");
      return (await client.query(`SELECT * FROM ${table}`)).rows as Row[];
    });
  const killSwitch = async (action: "activate_kill_switch" | "deactivate_kill_switch"): Promise<void> => {
    const res = await device.post("/executive/mutate", { grant_token: grant, action, parameters: action === "activate_kill_switch" ? { reason: "sys-fi03" } : {} });
    expect(res.status, res.text).toBe(200);
  };

  beforeAll(async () => {
    system = await System.create({ label: "fi03" });
    owner = system.db.owner;
    const stripeKey = `sys-stripe-${randomBytes(16).toString("hex")}`;
    const telegramToken = `sys-tg-${randomBytes(16).toString("hex")}`;
    chatId = String(900_000_000 + randomInt(1_000_000));
    system.scanner.addCanary("stripe_secret", stripeKey);
    system.scanner.addCanary("telegram_token", telegramToken);
    await addBusiness(bizA);
    await addBusiness(bizB);
    mismatch = await submitted(bizA, "a-avvik", 10_000, 9_000);
    pending = await submitted(bizA, "a-venter", 7_000, 7_000, "processing");
    agreeing = await submitted(bizB, "b-likt", 5_000, 5_000);
    await sql(
      `INSERT INTO finance_recurring_commitments (commitment_id, tenant_id, vendor_name, description, cadence, expected_amount_ore, source_mapping, start_date)
       VALUES ('commit-sys-fi03', $1, 'Syntetisk modelleverandør', 'sys-fi03', 'monthly', 100, $2::jsonb, current_date)`,
      [bizA, JSON.stringify({ source_model_or_service: "sys-fi03-model" })]
    );
    await sql("INSERT INTO cost_events (tenant_id, kind, amount_ore, currency, provider, model) VALUES ($1, 'model', 5000, 'NOK', 'sys', 'sys-fi03-model')", [bizA]);
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_FINANCE_OWNER_PAYMENTS: "on",
        JARVIS_STRIPE_SECRET_KEY: stripeKey,
        JARVIS_TELEGRAM_TOKEN: telegramToken,
        JARVIS_TELEGRAM_CHAT_ID: chatId,
        JARVIS_STRIPE_SYNC_HOUR: "0",
        JARVIS_FINANCE_SPEND_SWEEP_HOUR: "0",
        JARVIS_FINANCE_RECONCILE_HOUR: "0"
      }
    });
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-fi03-web", kind: "web_browser" });
    grant = await device.authorize({ channel: "web" });
  }, 90_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.negative("med nødbremsen på hoppes synk og avstemming over: ingen leverandørlesing, ingen endring, ingen funn og ikke noe varsel", async () => {
    await killSwitch("activate_kill_switch");
    for (const job of [SYNC, RECONCILE]) {
      const row = await runJob(job);
      expect([row["completed_at"] !== null, row["last_error"]], job).toEqual([true, "skipped_kill_switch"]);
    }
    expect(providerReads()).toEqual([]);
    expect((await intentRows(bizA)).map((r) => r[1])).toEqual(["provider_acknowledged", "provider_acknowledged"]);
    expect([await findings(bizA), await runs(bizA)]).toEqual([[], []]);
    expect(alerts()).toEqual([]);
    await killSwitch("deactivate_kill_switch");
  }, 60_000);

  flow.step("synken henter leverandørens tilstand for hver virksomhets innsendte betalinger: oppgjort med leverandørens beløp, en `processing` blir stående", async () => {
    completedNormally(await runJob(SYNC));
    expect(providerReads()).toEqual([mismatch, pending, agreeing].map((s) => `/v1/payment_intents/${s.providerRef}`).sort());
    expect(await intentRows(bizA)).toEqual([[mismatch.intentId, "settled", "9000"], [pending.intentId, "provider_acknowledged", "7000"]]);
    expect(await intentRows(bizB)).toEqual([[agreeing.intentId, "settled", "5000"]]);
  }, 60_000);

  flow.step("utgiftssveipet: modellkostnaden blir en utgiftspost koblet til forpliktelsen og flagget for beløpsavvik, kun for virksomheten den tilhører", async () => {
    completedNormally(await runJob(SPEND));
    const records = await system.rows.of("finance_spend_records", bizA);
    expect(records.map((r) => [r["source_family"], String(r["amount_ore"]), r["recurring_commitment_id"], r["reconciliation_state"], r["anomaly_flags"]]))
      .toEqual([["model_cost", "5000", "commit-sys-fi03", "matched", ["AMOUNT_DEVIATION"]]]);
    expect(await system.rows.count("finance_spend_records", bizB)).toBe(0);
  }, 60_000);

  flow.negative("et varsel som ikke kan leveres blir stående: funnet er lagret, jobben er ikke fullført og skal prøves igjen, eieren har ikke fått noe", async () => {
    system.vendors.telegram.failNext(400, "sendMessage");
    const row = await runJob(RECONCILE);
    expect([row["completed_at"], row["retry_after"] !== null]).toEqual([null, true]);
    expect(await findings(bizA)).toEqual([["provider_amount_mismatch", "critical", "open", mismatch.intentId]]);
    const [first] = await runs(bizA);
    expect((first?.["summary"] as Record<string, unknown>)["pending_alert"]).toHaveLength(1);
    expect((first?.["summary"] as Record<string, unknown>)["notified"]).toBe(false);
    expect(system.vendors.telegram.methods).toContain("sendMessage");
    expect(alerts()).toEqual([]);
    const lines = await until("fi03_varselfeil_logget", async () => {
      const found = (await system.startupFailures()).filter((line) => line.includes("finance_reconcile_notify_failed") || line.includes("daily_scheduler_tick_failed"));
      return found.length >= 2 ? found : undefined;
    }, 20_000, 250);
    expect(lines).toHaveLength(2);
    system.allowStderr({ msg: "finance_reconcile_notify_failed", match: { tenant_id: bizA }, reason: "den første sendMessage feiler med vilje; varselet skal da stå til neste kjøring" });
    system.allowStderr({ msg: "daily_scheduler_tick_failed", match: { job_name: RECONCILE }, reason: "jobben kaster etter ulevert varsel så dagen ikke bokføres som ferdig" });
  }, 60_000);

  flow.step("neste forsøk leverer det ventende varselet nøyaktig én gang til eierens chat, rydder ulevert-listen, og en senere kjøring varsler ikke på nytt", async () => {
    await sql("UPDATE scheduler_state SET retry_after = now() - interval '1 second' WHERE job_name = $1 AND completed_at IS NULL", [RECONCILE]);
    await fire();
    const row = await until("fi03_varsel_levert", async () => {
      const current = await jobRow(RECONCILE);
      return current?.["completed_at"] ? current : undefined;
    }, 30_000, 200);
    expect(row["attempts"]).toBe(2);
    expect(alerts()).toHaveLength(1);
    const alert = alerts()[0];
    expect(alert?.chatId).toBe(chatId);
    expect(alert?.text).toContain(`Finansavstemming (${bizA}): 1 nye/gjenåpnede funn (1 kritiske)`);
    expect(alert?.text).toContain(mismatch.intentId);
    expect((await runs(bizA)).map((r) => "pending_alert" in (r["summary"] as Record<string, unknown>))).toEqual([false, false]);
    expect(((await runs(bizA))[1]?.["summary"] as Record<string, unknown>)["notified"]).toBe(true);
    completedNormally(await runJob(RECONCILE));
    expect(await runs(bizA)).toHaveLength(3);
    expect(alerts(), "et uendret åpent funn varsles ikke på nytt").toHaveLength(1);
    expect(await findings(bizA)).toHaveLength(1);
  }, 60_000);

  flow.step("eierens egen betaling i persontenanten: opprettet, godkjent og sendt inn av eieren, synket og avstemt av de samme jobbene, med avvik til eierens Telegram", async () => {
    const post = async (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await device.post(path, { grant_token: grant, ...body });
      expect(res.status, res.text).toBe(200);
      return (res.body as { data: Record<string, unknown> }).data;
    };
    const created = await post("/finance/actions", {
      action: "create_payment_intent",
      parameters: { idempotency_key: `sys-${flow.id.toLowerCase()}-eier`, purpose: "sys-fi03", amount_ore: 8_000, currency: "NOK", vendor_name: "Syntetisk mottaker", account_code: "6540", provider: "stripe" }
    });
    const intentId = String(created["payment_intent_id"]);
    const requested = await post("/finance/actions", { action: "request", parameters: { tool: "finance.submit_payment_intent", payment_intent_id: intentId } });
    await post("/confirmations", { action: "decide", parameters: { confirmation_id: requested["confirmation_id"], decision: "approve" } });
    const [submittedRow] = await system.rows.of("payment_intents", owner.tenantId);
    expect(submittedRow).toMatchObject({ payment_intent_id: intentId, state: "provider_acknowledged" });
    const providerRef = String(submittedRow?.["provider_ref"]);
    system.vendors.stripe.setIntentState(providerRef, { status: "succeeded", amount: 7_500 });
    const alertsBefore = alerts().length;

    completedNormally(await runJob(SYNC));
    expect(providerReads()).toContain(`/v1/payment_intents/${providerRef}`);
    expect(await intentRows(owner.tenantId)).toEqual([[intentId, "settled", "7500"]]);
    completedNormally(await runJob(RECONCILE));
    expect(await findings(owner.tenantId)).toEqual([["provider_amount_mismatch", "critical", "open", intentId]]);
    const sent = alerts().slice(alertsBefore);
    expect(sent.map((a) => a.chatId)).toEqual([chatId]);
    expect(sent[0]?.text).toContain(`Finansavstemming (${owner.tenantId}): 1 nye/gjenåpnede funn (1 kritiske)`);
    expect(sent[0]?.text).toContain(intentId);
    for (const table of ["payment_intents", "finance_reconciliation_findings"]) expect((await seenByRuntime(bizB, table)).filter((r) => r["tenant_id"] === owner.tenantId), table).toEqual([]);
  }, 90_000);

  flow.tenantProbe("virksomhet B er upåvirket og ser aldri A sitt: ingen funn eller varsel for B, A sine funn og utgiftsposter er usynlige under B sin RLS-kontekst", async () => {
    expect(await findings(bizB)).toEqual([]);
    expect(alerts().filter((a) => a.text.includes(bizB) || a.text.includes(agreeing.intentId))).toEqual([]);
    for (const table of ["payment_intents", "finance_reconciliation_findings", "finance_reconciliation_runs", "finance_spend_records", "finance_recurring_commitments"]) {
      const own = await seenByRuntime(bizA, table);
      expect(own.length, `${table}: A ser sine egne rader`).toBeGreaterThan(0);
      expect((await seenByRuntime(bizB, table)).filter((r) => r["tenant_id"] !== bizB), `${table}: B ser ingen andres rader`).toEqual([]);
    }
    const report = await system.rows.isolationReport([bizA, bizB, owner.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["payment_intents", "finance_reconciliation_findings", "finance_spend_records"]) expect(report.populated, table).toContain(table);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
