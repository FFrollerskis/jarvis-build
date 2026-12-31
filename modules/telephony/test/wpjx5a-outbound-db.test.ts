import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CommsStore, createContentHasher, optOutHash, parseCommsConfig, rateCaps, recipientHash, recipientHint, type MarketingBasisPort } from "@jarvis/comms";
import { ConversationGraphService } from "@jarvis/conversation-graph";
import { FakeTelephonyAdapter, TELEPHONY_WEBHOOK_SECRET_REF, signFakeWebhook } from "../src/adapter.ts";
import { AdminService } from "../src/admin.ts";
import { ownerEvent, type TelephonyContext } from "../src/context.ts";
import { InboundService } from "../src/inbound.ts";
import { MARKETING_EVIDENCE_MAX_AGE_MS, MAX_QUEUED_CALLS, OutboundService, dialRequestId } from "../src/outbound.ts";
import type { EnqueueCallInput } from "../src/params.ts";
import { TelephonyStore } from "../src/store.ts";
import { sweepTelephony } from "../src/sweep.ts";
import { seedTenants, startTelephonyDb, testNumber, type TelephonyDb } from "./support/db.ts";

/**
 * WP-JX5a L2/L5: den utgående køen mot ekte Postgres, ekte kommunikasjonspolicy og journal, og falsk leverandør. Akseptanse: aldri et anrop til feil tenant/nummer/mottaker, markedsføring uten fersk kontroll stoppes,
 * høyst én ringing per krav, uavklart ringes aldri på nytt, brems stopper køen.
 */
const A = "jx5a-out-a";
const B = "jx5a-out-b";
// Onsdag kl. 11:00 norsk tid (utenom helligdag); testene flytter klokken når vindu/foreldelse prøves.
const WEDNESDAY_11 = Date.parse("2027-01-13T10:00:00Z");
const PEPPER = randomBytes(32).toString("hex");
const SECRET = randomBytes(24).toString("hex");

let db: TelephonyDb;
let nowMs = WEDNESDAY_11;
const clock = (): Date => new Date(nowMs);
let store: TelephonyStore;
let comms: CommsStore;
let graph: ConversationGraphService;
let admin: AdminService;
let outbound: OutboundService;
let inbound: InboundService;
const adapter = new FakeTelephonyAdapter();
let brake: () => Promise<boolean> = async () => true;
let reservation: "not_reserved" | "reserved" | "unverified" = "unverified";
let consent = false;
const marketing: MarketingBasisPort = { priorConsent: async () => consent, reservationRegister: async () => reservation };

const ctxA: TelephonyContext = { tenantId: A, space: "business", actor: { person_id: "p-a", session_id: "s-a" } };
const ctxB: TelephonyContext = { tenantId: B, space: "business", actor: { person_id: "p-b", session_id: "s-b" } };
const ctxAPersonal: TelephonyContext = { tenantId: A, space: "personal", actor: { person_id: "p-a", session_id: "s-a" } };

const NUMBER_A = testNumber(1000);
const NUMBER_A2 = testNumber(1001);
const NUMBER_B = testNumber(1002);
let numberA = "";
let numberA2 = "";
let numberB = "";

let recipients = 2000;
const nextRecipient = (): string => testNumber((recipients += 1));
let requests = 0;
const nextRequest = (): string => `req-${(requests += 1)}-${randomBytes(4).toString("hex")}`;

const call = (recipient: string, extra: Partial<EnqueueCallInput> = {}): EnqueueCallInput => ({
  request_id: nextRequest(), number_id: numberA, recipient, purpose: "transactional", purpose_basis: "order_or_agreement_followup", text: "Hei, det gjelder avtalen vår.", ...extra
});

const config = parseCommsConfig({ JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "phone", JARVIS_COMMS_CALLS: "on", JARVIS_COMMS_MAX_PER_ACCOUNT_HOUR: "1000" });

const service = (over: Partial<ConstructorParameters<typeof OutboundService>[0]> = {}): OutboundService =>
  new OutboundService({ store, comms, graph, config, contentHasher: async () => createContentHasher(PEPPER), adapter, brakeClear: () => brake(), marketing, ownerTenants: [A], ...over });

beforeAll(async () => {
  db = await startTelephonyDb("jx5a-out");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: "p-a" }, { tenant_id: B, person_id: "p-b" }]);
  store = new TelephonyStore(db.appPool, { retentionDays: 30, clock });
  comms = new CommsStore(db.appPool, clock);
  graph = new ConversationGraphService(db.appPool);
  admin = new AdminService(store, graph, [A]);
  outbound = service();
  inbound = new InboundService({ store, adapter, graph, secrets: { get: async (ref) => (ref === TELEPHONY_WEBHOOK_SECRET_REF ? SECRET : null) }, brakeClear: () => brake(), tenants: [A, B] });
  numberA = (await admin.configureNumber(ctxA, { e164: NUMBER_A, transfer_e164: testNumber(1900), max_active_inbound: 5 })).number_id;
  numberA2 = (await admin.configureNumber(ctxA, { e164: NUMBER_A2 })).number_id;
  numberB = (await admin.configureNumber(ctxB, { e164: NUMBER_B })).number_id;
  await comms.authorizeAccount(A, "business", { channel: "phone", account_ref: NUMBER_A, provider: "twilio", source: "tool" }, ctxA.actor);
  await comms.authorizeAccount(B, "business", { channel: "phone", account_ref: NUMBER_B, provider: "telnyx", source: "tool" }, ctxB.actor);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 60_000);

beforeEach(() => {
  nowMs = WEDNESDAY_11;
  brake = async () => true;
  reservation = "unverified";
  consent = false;
  adapter.behaviour = "accept";
});

const session = async (callId: string): Promise<Record<string, unknown>> => (await db.adminPool.query("SELECT * FROM telephony_call_sessions WHERE call_id = $1", [callId])).rows[0] as Record<string, unknown>;
// Sortert på forsøkets versjonsnummer i request_id (`tel-<anrop>-<versjon>`): testklokken gir like tidsstempler, så `created_at` kan ikke rangere radene.
const journal = async (callId: string): Promise<Array<Record<string, unknown>>> => (await db.adminPool.query("SELECT * FROM comms_outbound_log WHERE request_id LIKE $1 ORDER BY length(request_id), request_id", [`tel-${callId}-%`])).rows as Array<Record<string, unknown>>;
const dialsTo = (recipient: string): number => adapter.dials.filter((d) => d.to === recipient).length;
/** Lukker alle åpne utgående anrop i tenant A, så tak og køgrense ikke flyter mellom testene. */
const drain = async (): Promise<void> => {
  const open = (await db.adminPool.query("SELECT call_id, state FROM telephony_call_sessions WHERE tenant_id = $1 AND direction = 'outbound' AND state IN ('queued', 'unknown')", [A])).rows as { call_id: string; state: string }[];
  for (const row of open) await (row.state === "queued" ? admin.cancel(ctxA, row.call_id) : admin.close(ctxA, row.call_id, "failed"));
};
const queued = async (recipient = nextRecipient(), extra: Partial<EnqueueCallInput> = {}): Promise<string> => (await outbound.enqueue(ctxA, call(recipient, extra))).call.call_id;

describe("kø og utsendelse", () => {
  it("køen ringer ikke; utsendelsen ringer nøyaktig riktig mottaker fra riktig nummer med AI-opplysningen først", async () => {
    const recipient = nextRecipient();
    const result = await outbound.enqueue(ctxA, call(recipient));
    expect(result.deduplicated).toBe(false);
    expect(result.call).toMatchObject({ state: "queued", direction: "outbound", number_id: numberA, purpose: "transactional", remote_hint: recipientHint("phone", recipient) });
    expect(JSON.stringify(result)).not.toContain(recipient);
    expect(dialsTo(recipient)).toBe(0);
    const id = result.call.call_id;
    expect(await outbound.check(ctxA, id)).toMatchObject({ exists: true, allowed: true, denial_codes: [], channel: "phone", recipient: { hint: recipientHint("phone", recipient) } });

    const placed = await outbound.place(ctxA, id, "cred-value");
    expect(adapter.dials.filter((d) => d.to === recipient)).toEqual([expect.objectContaining({ from: NUMBER_A, to: recipient, credential: "cred-value", idempotency_key: dialRequestId(id, 2) })]);
    const dial = adapter.dials.find((d) => d.to === recipient)!;
    expect(dial.script.startsWith(config.ai_disclosure_text)).toBe(true);
    expect(dial.script).toContain("Hei, det gjelder avtalen vår.");
    const row = await session(id);
    expect(row).toMatchObject({ state: "ringing", provider: "fake", provider_call_id: placed.external_id });
    expect(await journal(id)).toEqual([expect.objectContaining({ status: "sent", provider_message_id: placed.external_id, account_ref: NUMBER_A })]);
    expect(row["comms_log_id"]).toBe((await journal(id))[0]!["log_id"]);
    const again = await outbound.place(ctxA, id, "cred-value");
    expect(again).toMatchObject({ external_id: placed.external_id, data: { deduplicated: true } });
    expect(dialsTo(recipient)).toBe(1);
  });

  it("samme request_id og innhold = samme anrop; annet innhold eller annet rom = kollisjon", async () => {
    const input = call(nextRecipient());
    const first = await outbound.enqueue(ctxA, input);
    const second = await outbound.enqueue(ctxA, input);
    expect(second).toMatchObject({ deduplicated: true, call: { call_id: first.call.call_id } });
    await expect(outbound.enqueue(ctxA, { ...input, text: "En annen tekst" })).rejects.toThrow("idempotency_key_collision");
    await expect(outbound.enqueue(ctxAPersonal, input)).rejects.toThrow(/idempotency_key_collision|telephony_number_not_active/);
    await drain();
  });

  it("feil tenant, nummer eller mottaker: ingenting ringes", async () => {
    const before = adapter.dials.length;
    const id = await queued();
    await expect(outbound.place(ctxB, id, "c")).rejects.toThrow("telephony_call_not_found");
    await expect(outbound.place(ctxAPersonal, id, "c")).rejects.toThrow("telephony_call_not_found");
    expect(await outbound.check(ctxB, id)).toMatchObject({ exists: false, allowed: false });
    await expect(outbound.enqueue(ctxB, call(nextRecipient()))).rejects.toThrow("telephony_number_not_active");
    await expect(outbound.enqueue(ctxA, call(nextRecipient(), { number_id: numberB }))).rejects.toThrow("telephony_number_not_active");
    await expect(outbound.enqueue(ctxA, call(NUMBER_A2))).rejects.toThrow("telephony_recipient_is_own_number");
    await expect(outbound.enqueue(ctxA, call("12345"))).rejects.toThrow("telephony_recipient_invalid");
    await expect(outbound.enqueue(ctxA, call(nextRecipient(), { number_id: numberA2 }))).rejects.toThrow("account_not_authorized");
    await expect(outbound.enqueue(ctxA, { ...call(nextRecipient()), callback_of: "tcl_" + "a".repeat(26) })).rejects.toThrow("telephony_recipient_or_callback_required");
    expect(adapter.dials.length).toBe(before);
    await drain();
  });

  it("policyen kontrolleres FØR kø: avmelding, hemmelighet i manus, reklame uten samtykke, manglende grunnlag", async () => {
    const opted = nextRecipient();
    await comms.recordOptOut(A, "business", { channel: "sms", recipient_hash: optOutHash(A, "sms", opted), recipient_hint: "x", source: "owner_recorded", recorded_by: "p-a" });
    await expect(outbound.enqueue(ctxA, call(opted))).rejects.toThrow("recipient_opted_out");
    await expect(outbound.enqueue(ctxA, call(nextRecipient(), { text: `Passordet er ${"ghp_".concat("A".repeat(36))}` }))).rejects.toThrow("content_contains_secret");
    await expect(outbound.enqueue(ctxA, { ...call(nextRecipient()), purpose_basis: undefined })).rejects.toThrow("purpose_basis_required");
    await expect(outbound.enqueue(ctxA, call(nextRecipient(), { purpose: "marketing", text: "Tilbud! Svar STOPP for å reservere deg." }))).rejects.toThrow(/marketing_blocked/);
    const denied = await db.adminPool.query("SELECT count(*)::int AS n FROM comms_outbound_log WHERE tenant_id = $1 AND status = 'denied'", [A]);
    expect((denied.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(4);
  });

  it("kontrolleres IGJEN før utsendelse: en avmelding etter innleggelse stopper ringingen og anropet blir stående", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    await comms.recordOptOut(A, "business", { channel: "phone", recipient_hash: optOutHash(A, "phone", recipient), recipient_hint: "x", source: "owner_recorded", recorded_by: "p-a" });
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("recipient_opted_out");
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("queued");
    await drain();
  });

  it("ringevindu: innleggelse om natten er lov, utsendelse ikke; om dagen virker den", async () => {
    nowMs = Date.parse("2027-01-13T22:30:00Z");
    const recipient = nextRecipient();
    const id = await queued(recipient);
    expect(await outbound.check(ctxA, id)).toMatchObject({ allowed: false, denial_codes: expect.arrayContaining(["outside_call_window"]) });
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("outside_call_window");
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("queued");
    nowMs = WEDNESDAY_11 + 86_400_000;
    await outbound.place(ctxA, id, "c");
    expect(dialsTo(recipient)).toBe(1);
  });

  it("utløpt kø ringes aldri", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    nowMs = WEDNESDAY_11 + 73 * 3_600_000;
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("telephony_call_expired");
    expect(dialsTo(recipient)).toBe(0);
    await drain();
  });

  it("ratetaket: et nytt anrop til samme mottaker samme døgn legges ikke i kø", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    const placed = await outbound.place(ctxA, id, "c");
    const done = Buffer.from(JSON.stringify({ type: "status", event_id: `evt-${id}`, provider_call_id: placed.external_id, service_number: NUMBER_A, status: "completed" }));
    expect((await inbound.handle({ headers: signFakeWebhook(SECRET, done, clock()), rawBody: done })).status).toBe(200);
    expect((await session(id))["state"]).toBe("completed");
    await expect(outbound.enqueue(ctxA, call(recipient))).rejects.toThrow("rate_limit_calls_per_number_day");
  });

  it("ett åpent anrop per mottaker og et tak på køen", async () => {
    const recipient = nextRecipient();
    await queued(recipient);
    await expect(outbound.enqueue(ctxA, call(recipient))).rejects.toThrow("telephony_recipient_already_queued");
    await drain();
    for (let i = 0; i < MAX_QUEUED_CALLS; i += 1) await queued();
    await expect(outbound.enqueue(ctxA, call(nextRecipient()))).rejects.toThrow("telephony_queue_full");
    await drain();
  }, 120_000);
});

describe("utgående samtaler avslått", () => {
  it("uten `JARVIS_COMMS_CALLS` legges ingenting i kø og ingenting ringes, selv for et allerede køet anrop", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    const off = service({ config: parseCommsConfig({ JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "phone" }) });
    await expect(off.enqueue(ctxA, call(nextRecipient()))).rejects.toThrow("telephony_calls_not_enabled");
    await expect(off.place(ctxA, id, "c")).rejects.toThrow("telephony_calls_not_enabled");
    expect(await off.check(ctxA, id)).toMatchObject({ allowed: false, denial_codes: expect.arrayContaining(["telephony_calls_not_enabled"]) });
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("queued");
    await drain();
  });
});

describe("lagringslaget", () => {
  it("nekter hemmelighetsformet manus, grunnlagsnotat og kontekst-id uansett vei inn (lukket kode, ingen rad)", async () => {
    // Satt sammen ved kjøring: ingen hemmelighetsformet literal i repoet.
    const shaped = ["ghp", "_", "A1b2".repeat(9)].join("");
    const before = (await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_call_sessions")).rows[0] as { n: number };
    const create = (extra: Record<string, string>) =>
      store.tx(A, ["business"], (client) =>
        store.createSession(client, { tenant_id: A, space: "business", direction: "outbound", number_id: numberA, idempotency_key: `direct-${nextRequest()}`, ...extra }, { event_type: "enqueued", reason: "owner_request", context: ownerEvent(ctxA) }));
    await expect(create({ script: shaped })).rejects.toThrow("telephony_content_contains_secret");
    await expect(create({ purpose_basis_note: shaped })).rejects.toThrow("telephony_content_contains_secret");
    await expect(admin.configureNumber({ ...ctxA, actor: { person_id: "p-a", session_id: shaped } }, { e164: testNumber(1950) })).rejects.toThrow("telephony_content_contains_secret");
    expect((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_call_sessions")).rows[0]).toEqual(before);
    expect((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_numbers WHERE e164 = $1", [testNumber(1950)])).rows[0]).toEqual({ n: 0 });
  });
});

describe("markedsføring", () => {
  const promo = (recipient: string): EnqueueCallInput => call(recipient, { purpose: "marketing", text: "Tilbud denne uken! Svar STOPP for å reservere deg." });

  it("uten bestått, datert kontroll stoppes den; med kontroll lagres beviset på anropet", async () => {
    consent = true;
    for (const bad of ["reserved", "unverified"] as const) {
      reservation = bad;
      await expect(outbound.enqueue(ctxA, promo(nextRecipient()))).rejects.toThrow(/marketing_/);
    }
    reservation = "not_reserved";
    consent = false;
    await expect(outbound.enqueue(ctxA, promo(nextRecipient()))).rejects.toThrow("marketing_blocked_no_registered_consent");
    consent = true;
    const recipient = nextRecipient();
    const id = (await outbound.enqueue(ctxA, promo(recipient))).call.call_id;
    expect((await session(id))["marketing_check"]).toEqual({ checked_at: clock().toISOString(), reservation_register: "not_reserved", prior_consent: true });
    await drain();
  });

  it("beviset hentes for seg: trekkes samtykket (eller endres registeret) mellom policyen og beviset, legges ingenting i kø", async () => {
    for (const which of ["consent", "reservation"] as const) {
      let consentReads = 0;
      let registerReads = 0;
      // Første avlesning er policyens (i `enqueue`), andre er bevisets.
      const changing: MarketingBasisPort = {
        priorConsent: async () => (which === "consent" ? (consentReads += 1) === 1 : true),
        reservationRegister: async () => (which === "reservation" && (registerReads += 1) > 1 ? "reserved" : "not_reserved")
      };
      const recipient = nextRecipient();
      await expect(service({ marketing: changing }).enqueue(ctxA, promo(recipient))).rejects.toThrow("telephony_marketing_check_failed");
      expect((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_call_sessions WHERE remote_hash = $1", [recipientHash(A, "phone", recipient)])).rows[0]).toEqual({ n: 0 });
    }
  });

  it("beviset må være ferskt og kontrollen kjøres på nytt ved utsendelse", async () => {
    consent = true;
    reservation = "not_reserved";
    const stale = nextRecipient();
    const staleId = (await outbound.enqueue(ctxA, promo(stale))).call.call_id;
    nowMs = WEDNESDAY_11 + MARKETING_EVIDENCE_MAX_AGE_MS + 60_000;
    await expect(outbound.place(ctxA, staleId, "c")).rejects.toThrow("telephony_marketing_check_stale");
    expect(dialsTo(stale)).toBe(0);
    nowMs = WEDNESDAY_11;
    const withdrawn = nextRecipient();
    const withdrawnId = (await outbound.enqueue(ctxA, promo(withdrawn))).call.call_id;
    consent = false;
    await expect(outbound.place(ctxA, withdrawnId, "c")).rejects.toThrow("marketing_blocked_no_registered_consent");
    expect(dialsTo(withdrawn)).toBe(0);
    expect((await session(withdrawnId))["state"]).toBe("queued");
    await drain();
  });
});

describe("brems, feil og gjenoppretting", () => {
  it("brems på stopper utsendelsen før kravet; brems som slår inn mellom kravet og ringingen legger tilbake i køen", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    brake = async () => false;
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("telephony_brake_active");
    expect((await session(id))["state"]).toBe("queued");
    // Bremsen ER på: intet krav tas (ingen «dialing» og ingen versjonsøkning), ikke bare «ingen ringing».
    expect((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_call_session_events WHERE call_id = $1 AND event_type = 'dispatch_started'", [id])).rows[0]).toEqual({ n: 0 });
    expect(await outbound.check(ctxA, id)).toMatchObject({ allowed: false, denial_codes: ["telephony_brake_active"] });
    let reads = 0;
    brake = async () => (reads += 1) === 1;
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("telephony_brake_active");
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("queued");
    brake = async () => {
      throw new Error("unreadable");
    };
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("telephony_brake_active");
    brake = async () => true;
    await outbound.place(ctxA, id, "c");
    expect(dialsTo(recipient)).toBe(1);
  });

  it("kravet tapt rett før ringingen (en annen vei har flyttet anropet): ingen ringing, og tilstanden røres ikke", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    let reads = 0;
    brake = async () => {
      // Andre avlesning er den i adapterbroen, rett før ringingen.
      if ((reads += 1) === 2) {
        await store.tx(A, ["business"], async (client) => {
          const current = (await store.lockSession(client, A, id, ["business"]))!;
          await store.transition(client, current, { to: "unknown", event: "outcome_unknown", reason: "outcome_unknown", context: ownerEvent(ctxA) });
        });
      }
      return true;
    };
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("telephony_claim_lost");
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("unknown");
    await drain();
  });

  it("et avsendernummer som tilbakekalles ringer aldri: verken etter innleggelsen eller mellom kravet og ringingen", async () => {
    const register = async (): Promise<string> => {
      const e164 = nextRecipient();
      const id = (await admin.configureNumber(ctxA, { e164 })).number_id;
      await comms.authorizeAccount(A, "business", { channel: "phone", account_ref: e164, provider: "twilio", source: "tool" }, ctxA.actor);
      return id;
    };
    const before = adapter.dials.length;

    const early = await register();
    const first = (await outbound.enqueue(ctxA, call(nextRecipient(), { number_id: early }))).call.call_id;
    await admin.revokeNumber(ctxA, early);
    expect(await outbound.check(ctxA, first)).toMatchObject({ allowed: false, denial_codes: expect.arrayContaining(["telephony_number_not_active"]) });
    await expect(outbound.place(ctxA, first, "c")).rejects.toThrow("telephony_number_not_active");
    expect((await session(first))["state"]).toBe("queued");

    const late = await register();
    const second = (await outbound.enqueue(ctxA, call(nextRecipient(), { number_id: late }))).call.call_id;
    let reads = 0;
    brake = async () => {
      // Andre avlesning er den i adapterbroen: kravet er allerede tatt og committet.
      if ((reads += 1) === 2) await admin.revokeNumber(ctxA, late);
      return true;
    };
    await expect(outbound.place(ctxA, second, "c")).rejects.toThrow("telephony_number_not_active");
    expect((await session(second))["state"]).toBe("queued");
    expect(adapter.dials.length).toBe(before);
    await drain();
  });

  it("mottakeren ble et av eierens egne numre etter innleggelsen: ringes aldri, og preflight sier hvorfor", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    await admin.configureNumber(ctxA, { e164: recipient });
    expect(await outbound.check(ctxA, id)).toMatchObject({ allowed: false, denial_codes: expect.arrayContaining(["telephony_recipient_is_own_number"]) });
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("telephony_recipient_is_own_number");
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("queued");
    await drain();
  });

  it("egne numre gjelder alle eierens tenants: verken kø, preflight eller ringing mot et nummer i en annen eier-tenant", async () => {
    const both = service({ ownerTenants: [A, B] });
    await expect(both.enqueue(ctxA, call(NUMBER_B))).rejects.toThrow("telephony_recipient_is_own_number");
    const recipient = nextRecipient();
    const id = (await both.enqueue(ctxA, call(recipient))).call.call_id;
    await admin.configureNumber(ctxB, { e164: recipient });
    expect(await both.check(ctxA, id)).toMatchObject({ allowed: false, denial_codes: expect.arrayContaining(["telephony_recipient_is_own_number"]) });
    await expect(both.place(ctxA, id, "c")).rejects.toThrow("telephony_recipient_is_own_number");
    expect(dialsTo(recipient)).toBe(0);
    expect((await session(id))["state"]).toBe("queued");
    await drain();
  });

  it("uavklart utfall blir unknown, ringes aldri på nytt og sperrer mottakeren til eieren har avklart det", async () => {
    adapter.behaviour = "crash";
    const recipient = nextRecipient();
    const id = await queued(recipient);
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow(/outcome_unknown/);
    expect((await session(id))["state"]).toBe("unknown");
    expect((await journal(id))[0]).toMatchObject({ status: "outcome_unknown" });
    adapter.behaviour = "accept";
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("outcome_unknown:telephony_call_unresolved");
    expect(dialsTo(recipient)).toBe(1);
    await expect(outbound.enqueue(ctxA, call(recipient))).rejects.toThrow(/telephony_recipient_already_queued|rate_limit_calls_per_number_day/);
    expect((await admin.close(ctxA, id, "completed")).state).toBe("completed");
    // en gjentatt avklaring er uten virkning (ingen ny hendelse), og et annet utfall avvises: gatewayen kaller handlingen «trygg å gjenta»
    const events = (await session(id))["version"];
    expect((await admin.close(ctxA, id, "completed")).state).toBe("completed");
    await expect(admin.close(ctxA, id, "failed")).rejects.toThrow("telephony_call_not_closable");
    expect((await session(id))["version"]).toBe(events);
  });

  it("avslag fra leverandøren avslutter anropet som feilet", async () => {
    adapter.behaviour = "reject";
    const id = await queued();
    await expect(outbound.place(ctxA, id, "c")).rejects.toThrow("comms_provider_rejected");
    expect(await session(id)).toMatchObject({ state: "failed", end_reason: "provider_rejected", remote_e164: null, script: null });
  });

  it("feil som beviselig oppstod før sending legger tilbake i køen, og neste forsøk får ny journal-id", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    let fail = true;
    const flaky = new FakeTelephonyAdapter();
    const original = flaky.placeCall.bind(flaky);
    flaky.placeCall = async (input, credential) => {
      if (fail) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      return original(input, credential);
    };
    const svc = service({ adapter: flaky });
    await expect(svc.place(ctxA, id, "c")).rejects.toThrow("ECONNREFUSED");
    expect((await session(id))["state"]).toBe("queued");
    fail = false;
    await svc.place(ctxA, id, "c");
    expect(flaky.dials).toHaveLength(1);
    expect((await journal(id)).map((j) => j["status"])).toEqual(["failed", "sent"]);
    expect(dialsTo(recipient)).toBe(0);
  });

  it("to samtidige utsendelser av samme anrop ringer nøyaktig én gang", async () => {
    const recipient = nextRecipient();
    const id = await queued(recipient);
    const results = await Promise.allSettled([outbound.place(ctxA, id, "c"), outbound.place(ctxA, id, "c"), outbound.place(ctxA, id, "c")]);
    expect(dialsTo(recipient)).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    for (const r of results) if (r.status === "rejected") expect(String(r.reason)).toMatch(/outcome_unknown:telephony_call_in_flight/);
    expect((await session(id))["state"]).toBe("ringing");
  });

  it("sveipet rører ikke en sesjon som endres mellom utvalget og behandlingen", async () => {
    const id = await queued();
    await store.tx(A, ["business"], async (c) => store.transition(c, (await store.lockSession(c, A, id, ["business"]))!, { to: "dialing", event: "dispatch_started", reason: "owner_dispatch", context: ownerEvent(ctxA) }));
    const racing = Object.create(store) as TelephonyStore;
    racing.listDue = async (client, tenantId, cutoffs, limit) => {
      const rows = await store.listDue(client, tenantId, cutoffs, limit);
      for (const row of rows) {
        if (row.call_id === id) await store.transition(client, row, { to: "ringing", event: "provider_accepted", reason: "provider_accepted", context: ownerEvent(ctxA) });
      }
      return rows;
    };
    nowMs = Date.now() + 10 * 60_000;
    const result = await sweepTelephony({ store: racing, comms, provider: "fake" }, A);
    expect(result).toMatchObject({ recovered: 0, timed_out: 0, failed: 0 });
    expect((await session(id))["state"]).toBe("ringing");
    await store.tx(A, ["business"], async (c) => store.transition(c, (await store.lockSession(c, A, id, ["business"]))!, { to: "completed", event: "ended", reason: "provider_completed", context: ownerEvent(ctxA), patch: { end_reason: "completed_normal" } }));
  });

  it("sveipet avgjør et avbrutt krav fra journalen, ringer aldri, og avslutter utløpt kø og gamle samtaler", async () => {
    const claim = async (status: "none" | "requested" | "sent" | "failed"): Promise<{ id: string; recipient: string }> => {
      const recipient = nextRecipient();
      const id = await queued(recipient);
      const dialing = await store.tx(A, ["business"], async (c) => store.transition(c, (await store.lockSession(c, A, id, ["business"]))!, { to: "dialing", event: "dispatch_started", reason: "owner_dispatch", context: { actor_kind: "owner", channel: "tool", actor: ctxA.actor } }));
      if (status === "none") return { id, recipient };
      const begin = await comms.beginAttempt(A, "business", {
        request_id: dialRequestId(id, dialing.version), kind: "call", channel: "phone", account_ref: NUMBER_A, provider: "twilio", recipient_hash: recipientHash(A, "phone", recipient), recipient_hint: "x", purpose: "transactional",
        rule_evaluation: [], denial_codes: [], recipient_proof: { method: "explicit_param", identity_id: null, confidence: null, last_inbound_age_minutes: null }, content_sha256: "0".repeat(64), content_length: 1, ai_disclosure_applied: true, source: "tool", before_state: { v: 2 }
      }, ctxA.actor, 30, rateCaps("call", false, config));
      if (begin.kind !== "started") throw new Error("journal_not_started");
      if (status !== "requested") await comms.settleAttempt(A, "business", begin.log_id, { status, ...(status === "sent" ? { provider_message_id: `fake-${id}` } : {}) });
      return { id, recipient };
    };
    // Sveipet måler appklokkens «nå» mot databasens `updated_at`, mens køfristen regnes fra appklokken: begge må ankres i den virkelige klokka (ikke i den faste onsdagen), ellers avhenger utfallet av dagens dato.
    nowMs = Date.now();
    const none = await claim("none");
    const requested = await claim("requested");
    const sent = await claim("sent");
    const failed = await claim("failed");
    const stale = await queued();
    nowMs = Date.now() + 10 * 60_000;
    const before = adapter.dials.length;
    const result = await sweepTelephony({ store, comms, provider: "fake" }, A);
    expect(result).toMatchObject({ recovered: 4, failed: 0 });
    expect(await session(none.id)).toMatchObject({ state: "failed", end_reason: "not_sent" });
    expect(await session(failed.id)).toMatchObject({ state: "failed", end_reason: "not_sent" });
    expect((await session(requested.id))["state"]).toBe("unknown");
    expect(await session(sent.id)).toMatchObject({ state: "ringing", provider_call_id: `fake-${sent.id}` });
    expect((await session(stale))["state"]).toBe("queued");
    nowMs = Date.now() + 74 * 3_600_000;
    await sweepTelephony({ store, comms, provider: "fake" }, A);
    expect(await session(stale)).toMatchObject({ state: "expired", end_reason: "queue_expired" });
    expect((await session(sent.id))["state"]).toBe("unknown");
    expect(adapter.dials.length).toBe(before);

    // Et uavklart utfall beholder ikke persondata for alltid: etter 30 dager uten avklaring går det til en nøytral slutt-tilstand (aldri «fullført» eller «feilet» uten bevis), og vanlig oppbevaring tar over.
    nowMs = Date.now() + 29 * 86_400_000;
    await sweepTelephony({ store, comms, provider: "fake" }, A);
    expect(await session(requested.id)).toMatchObject({ state: "unknown", end_reason: null });
    expect((await session(requested.id))["remote_e164"]).not.toBeNull();
    nowMs = Date.now() + 31 * 86_400_000;
    await sweepTelephony({ store, comms, provider: "fake" }, A);
    for (const id of [requested.id, sent.id]) {
      expect(await session(id)).toMatchObject({ state: "expired", end_reason: "unresolved_expired", remote_e164: null, script: null });
      expect((await session(id))["retention_until"]).not.toBeNull();
    }
    expect((await db.adminPool.query("SELECT event_type, reason_code, actor_kind, channel FROM telephony_call_session_events WHERE call_id = $1 ORDER BY seq DESC LIMIT 1", [requested.id])).rows[0])
      .toEqual({ event_type: "expired", reason_code: "unresolved_expired", actor_kind: "system", channel: "sweep" });
    expect(adapter.dials.length).toBe(before);
    await drain();
  });
});

describe("tilbakeringing", () => {
  /** En innkommende samtale under brems blir en ventende tilbakeringing i tenant A. */
  const pendingCallback = async (): Promise<{ caller: string; sourceId: string }> => {
    const caller = nextRecipient();
    brake = async () => false;
    const raw = Buffer.from(JSON.stringify({ type: "incoming_call", event_id: `evt-pending-${recipients}`, provider_call_id: `call-pending-${recipients}`, service_number: NUMBER_A, remote_number: caller }));
    expect((await inbound.handle({ headers: signFakeWebhook(SECRET, raw, clock()), rawBody: raw })).status).toBe(200);
    brake = async () => true;
    const sourceId = String((await db.adminPool.query("SELECT call_id FROM telephony_call_sessions WHERE remote_e164 = $1 AND direction = 'inbound'", [caller])).rows[0].call_id);
    return { caller, sourceId };
  };
  const callbackFor = async (sourceId: string): Promise<string> =>
    (await outbound.enqueue(ctxA, { request_id: nextRequest(), number_id: numberA, callback_of: sourceId, purpose: "transactional", purpose_basis: "recipient_requested_contact", text: "Vi ringer tilbake." })).call.call_id;

  it("en køet tilbakeringing ringes bare så lenge kilden fortsatt venter: avbrutt kilde (også mellom kravet og ringingen) stopper den", async () => {
    const first = await pendingCallback();
    const queuedFirst = await callbackFor(first.sourceId);
    await admin.cancel(ctxA, first.sourceId);
    expect(await outbound.check(ctxA, queuedFirst)).toMatchObject({ allowed: false, denial_codes: expect.arrayContaining(["telephony_callback_not_pending"]) });
    await expect(outbound.place(ctxA, queuedFirst, "c")).rejects.toThrow("telephony_callback_not_pending");
    expect((await session(queuedFirst))["state"]).toBe("queued");
    expect(dialsTo(first.caller)).toBe(0);
    await drain();

    const second = await pendingCallback();
    const queuedSecond = await callbackFor(second.sourceId);
    let reads = 0;
    brake = async () => {
      // Andre avlesning er den i adapterbroen: kravet er allerede tatt og committet.
      if ((reads += 1) === 2) await admin.cancel(ctxA, second.sourceId);
      return true;
    };
    await expect(outbound.place(ctxA, queuedSecond, "c")).rejects.toThrow("telephony_callback_not_pending");
    expect((await session(queuedSecond))["state"]).toBe("queued");
    expect(dialsTo(second.caller)).toBe(0);
    await drain();
  });

  it("en tilbakeringing kan aldri gjelde en samtale som fortsatt pågår", async () => {
    const caller = nextRecipient();
    const raw = Buffer.from(JSON.stringify({ type: "incoming_call", event_id: `evt-live-${recipients}`, provider_call_id: `call-live-${recipients}`, service_number: NUMBER_A, remote_number: caller }));
    expect((await inbound.handle({ headers: signFakeWebhook(SECRET, raw, clock()), rawBody: raw })).status).toBe(200);
    const live = (await db.adminPool.query("SELECT call_id, state FROM telephony_call_sessions WHERE remote_e164 = $1", [caller])).rows[0] as { call_id: string; state: string };
    expect(live.state).toBe("active");
    await expect(callbackFor(live.call_id)).rejects.toThrow("telephony_callback_not_pending");
    const hangup = Buffer.from(JSON.stringify({ type: "status", event_id: `evt-live-end-${recipients}`, provider_call_id: `call-live-${recipients}`, service_number: NUMBER_A, status: "completed" }));
    await inbound.handle({ headers: signFakeWebhook(SECRET, hangup, clock()), rawBody: hangup });
  });

  it("en ventende tilbakeringing legges i kø med innringerens nummer og avsluttes når den er besvart", async () => {
    const caller = nextRecipient();
    brake = async () => false;
    const incoming = Buffer.from(JSON.stringify({ type: "incoming_call", event_id: `evt-in-${recipients}`, provider_call_id: `call-in-${recipients}`, service_number: NUMBER_A, remote_number: caller }));
    expect((await inbound.handle({ headers: signFakeWebhook(SECRET, incoming, clock()), rawBody: incoming })).status).toBe(200);
    brake = async () => true;
    const source = (await db.adminPool.query("SELECT call_id, state FROM telephony_call_sessions WHERE remote_e164 = $1", [caller])).rows[0] as { call_id: string; state: string };
    expect(source.state).toBe("callback_pending");
    expect((await admin.getCall(ctxA, source.call_id)).remote_number).toBe(caller);
    await expect(outbound.enqueue(ctxB, { request_id: nextRequest(), number_id: numberB, callback_of: source.call_id, purpose: "transactional", purpose_basis: "recipient_requested_contact", text: "Vi ringer tilbake." })).rejects.toThrow("telephony_callback_not_pending");
    const queuedCall = await outbound.enqueue(ctxA, { request_id: nextRequest(), number_id: numberA, callback_of: source.call_id, purpose: "transactional", purpose_basis: "recipient_requested_contact", text: "Vi ringer tilbake." });
    const placed = await outbound.place(ctxA, queuedCall.call.call_id, "c");
    expect(adapter.dials.at(-1)).toMatchObject({ to: caller, from: NUMBER_A });
    for (const status of ["answered", "completed"] as const) {
      const event = Buffer.from(JSON.stringify({ type: "status", event_id: `evt-${status}-${recipients}`, provider_call_id: placed.external_id, service_number: NUMBER_A, status }));
      await inbound.handle({ headers: signFakeWebhook(SECRET, event, clock()), rawBody: event });
    }
    expect((await session(queuedCall.call.call_id))["state"]).toBe("completed");
    expect(await session(source.call_id)).toMatchObject({ state: "completed", end_reason: "callback_resolved", remote_e164: null });
    await expect(admin.getCall(ctxA, source.call_id)).resolves.not.toHaveProperty("remote_number");
  });
});
