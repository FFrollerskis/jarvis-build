import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConversationGraphService } from "@jarvis/conversation-graph";
import { OrgDirectWriteDeniedError, setOrgDirectWritePort } from "@jarvis/core";
import { FakeTelephonyAdapter, TELEPHONY_WEBHOOK_SECRET_REF, signFakeWebhook, type Instruction } from "../src/adapter.ts";
import { EMERGENCY_TEXT } from "../src/emergency.ts";
import { InboundService, MAX_WEBHOOK_BYTES, MIN_WEBHOOK_SECRET_CHARS } from "../src/inbound.ts";
import { GREETING } from "../src/responses.ts";
import { TelephonyStore, type NumberRow } from "../src/store.ts";
import { sweepTelephony } from "../src/sweep.ts";
import { seedTenants, startTelephonyDb, testNumber, type TelephonyDb } from "./support/db.ts";

/**
 * WP-JX5a L4/L6: innkommende samtaler mot ekte Postgres og falsk leverandør. Negativt og adversarielt: forfalsket/gammel signatur, gjenspilling, annet innhold under samme id, feil nummer/tenant,
 * injeksjon i innringer-ID, samtidighet, nødord, brems. Ingen ytring og intet fullt nummer i hendelsene.
 */
const A = "jx5a-in-a";
const B = "jx5a-in-b";
const SECRET = randomBytes(24).toString("hex");

let db: TelephonyDb;
let store: TelephonyStore;
let graph: ConversationGraphService;
let brake = true;
let service: InboundService;
const adapter = new FakeTelephonyAdapter();
let mainA: NumberRow;
let smallA: NumberRow;
let mainB: NumberRow;

const register = (tenant: string, person: string, space: "business" | "project", e164: string, transfer: string | null, capacity: number): Promise<NumberRow> =>
  store.tx(tenant, [space], (c) => store.insertNumber(c, { tenant_id: tenant, space, e164, transfer_e164: transfer, max_active_inbound: capacity, actor: { person_id: person, session_id: "s-setup" } }));

beforeAll(async () => {
  db = await startTelephonyDb("jx5a-inbound");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: "p-a" }, { tenant_id: B, person_id: "p-b" }]);
  store = new TelephonyStore(db.appPool, { retentionDays: 30 });
  graph = new ConversationGraphService(db.appPool);
  // Samtalene i testene avsluttes ikke alle: hovednumrene har kapasitet så de ikke selv utløser overflow.
  mainA = await register(A, "p-a", "business", testNumber(100), testNumber(101), 50);
  smallA = await register(A, "p-a", "project", testNumber(102), null, 1);
  mainB = await register(B, "p-b", "business", testNumber(103), testNumber(104), 50);
  service = new InboundService({ store, adapter, graph, secrets: { get: async (ref) => (ref === TELEPHONY_WEBHOOK_SECRET_REF ? SECRET : null) }, brakeClear: async () => brake, tenants: [A, B] });
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 60_000);

beforeEach(() => {
  brake = true;
});

let seq = 0;
const id = (prefix: string): string => `${prefix}-${(seq += 1)}`;

interface Sent {
  readonly status: number;
  readonly body: { instructions?: Instruction[]; error?: string };
}

async function send(event: Record<string, unknown>, options: { secret?: string; skewSeconds?: number; tamper?: boolean } = {}): Promise<Sent> {
  const rawBody = Buffer.from(JSON.stringify(event));
  const headers = signFakeWebhook(options.secret ?? SECRET, rawBody, new Date(Date.now() + (options.skewSeconds ?? 0) * 1000));
  const reply = await service.handle({ headers, rawBody: options.tamper === true ? Buffer.concat([rawBody, Buffer.from(" ")]) : rawBody });
  return { status: reply.status, body: JSON.parse(reply.body) as Sent["body"] };
}

const incoming = (number: NumberRow, remote: string | null = testNumber(200), call = id("call")): Record<string, unknown> => ({ type: "incoming_call", event_id: id("evt"), provider_call_id: call, service_number: number.e164, remote_number: remote });
const speech = (number: NumberRow, call: string, utterance: string): Record<string, unknown> => ({ type: "speech", event_id: id("evt"), provider_call_id: call, service_number: number.e164, utterance });
const status = (number: NumberRow, call: string, value: string): Record<string, unknown> => ({ type: "status", event_id: id("evt"), provider_call_id: call, service_number: number.e164, status: value });
const transferResult = (number: NumberRow, call: string, value: "completed" | "failed"): Record<string, unknown> => ({ type: "transfer_result", event_id: id("evt"), provider_call_id: call, service_number: number.e164, result: value });

const session = async (call: string): Promise<Record<string, unknown>> => (await db.adminPool.query("SELECT * FROM telephony_call_sessions WHERE provider_call_id = $1", [call])).rows[0] as Record<string, unknown>;
const events = async (call: string): Promise<Array<Record<string, unknown>>> =>
  (await db.adminPool.query("SELECT e.* FROM telephony_call_session_events e JOIN telephony_call_sessions s USING (tenant_id, call_id) WHERE s.provider_call_id = $1 ORDER BY e.seq", [call])).rows as Array<Record<string, unknown>>;
const sessionCount = async (): Promise<number> => ((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_call_sessions")).rows[0] as { n: number }).n;
const says = (sent: Sent): string => (sent.body.instructions ?? []).map((i) => (i.kind === "say" ? i.text : i.kind === "transfer" ? `->${i.to}` : i.kind)).join(" | ");

describe("ruting og hilsen", () => {
  it("et ukjent nummer legges på uten å lagre noe", async () => {
    const before = await sessionCount();
    const sent = await send({ type: "incoming_call", event_id: id("evt"), provider_call_id: id("call"), service_number: testNumber(999), remote_number: testNumber(200) });
    expect(sent.status).toBe(200);
    expect(sent.body.instructions).toEqual([{ kind: "hangup" }]);
    expect(await sessionCount()).toBe(before);
  });

  it("hilsen med AI-opplysning og nødnummer, lytting, og sesjonen er aktiv i nummerets tenant og rom", async () => {
    const event = incoming(mainA);
    const sent = await send(event);
    expect(sent.body.instructions).toEqual([{ kind: "say", text: GREETING }, { kind: "gather_speech" }]);
    expect(GREETING.indexOf("AI-assistent")).toBeGreaterThan(-1);
    expect(GREETING).toContain("113");
    const row = await session(event["provider_call_id"] as string);
    expect(row).toMatchObject({ tenant_id: A, memory_space_id: "business", state: "active", direction: "inbound", identity_confidence: "unknown", identity_id: null, emergency: false, actor_person_id: "p-a", source: "webhook" });
    expect(row["remote_hint"]).not.toContain(testNumber(200));
    expect((await events(row["provider_call_id"] as string)).map((e) => e["event_type"])).toEqual(["received", "accepted"]);
  });

  it("tenant avgjøres av nummeret som ringes, aldri av innringeren", async () => {
    const event = incoming(mainB);
    await send(event);
    expect((await session(event["provider_call_id"] as string))["tenant_id"]).toBe(B);
  });

  it("innringer-ID gir kun konfidens: svaret er identisk for kjent og ukjent, og svak lenke er «uncertain»", async () => {
    const known = testNumber(201);
    const weak = testNumber(202);
    await graph.linkChannelIdentity(A, "business", { channel: "phone", channel_identifier: known, confidence: 1, match_method: "exact_phone_e164", display_name: "Kjent" });
    await graph.linkChannelIdentity(A, "business", { channel: "phone", channel_identifier: weak, confidence: 0.4, match_method: "manual", display_name: "Kanskje" });
    const stranger = await send(incoming(mainA, testNumber(203)));
    const matched = incoming(mainA, known);
    const matchedReply = await send(matched);
    const uncertain = incoming(mainA, weak);
    await send(uncertain);
    expect(matchedReply.body).toEqual(stranger.body);
    expect((await session(matched["provider_call_id"] as string))["identity_confidence"]).toBe("matched");
    expect((await session(uncertain["provider_call_id"] as string))["identity_confidence"]).toBe("uncertain");
    // Tenant B har samme nummer lenket i egen graf? Nei: A sin lenke gir ALDRI treff for B.
    const cross = incoming(mainB, known);
    await send(cross);
    expect((await session(cross["provider_call_id"] as string))["identity_confidence"]).toBe("unknown");
  });

  it("injeksjon og søppel i innringer-ID lagres aldri: behandles som skjult nummer", async () => {
    for (const bad of ["'; DROP TABLE telephony_call_sessions; --", "<script>alert(1)</script>", "anonymous", "+47", "x".repeat(150)]) {
      const event = incoming(mainA, bad);
      const sent = await send(event);
      expect(sent.status, bad).toBe(200);
      const row = await session(event["provider_call_id"] as string);
      expect(row).toMatchObject({ remote_e164: null, remote_hash: null, remote_hint: null });
      expect(JSON.stringify(await events(event["provider_call_id"] as string))).not.toContain("DROP");
    }
    expect(await sessionCount()).toBeGreaterThan(0);
  });
});

describe("overføring, tilbakeringing og nød", () => {
  it("vanlig tale -> menneskelig overføring -> fullført", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    const sent = await send(speech(mainA, call, "Jeg lurer på en bestilling"));
    // Nødnummeret nevnes også i den vanlige overføringen: en nødsak som ikke ble gjenkjent skal aldri gå uten det.
    expect(sent.body.instructions).toEqual([{ kind: "say", text: "Jeg setter deg over til et menneske. Ved fare for liv eller helse, ring 113." }, { kind: "transfer", to: mainA.transfer_e164 }]);
    expect((await session(call))["state"]).toBe("transfer_pending");
    expect((await send(transferResult(mainA, call, "completed"))).body.instructions).toEqual([]);
    const row = await session(call);
    expect(row).toMatchObject({ state: "transferred", end_reason: "transferred_to_human", remote_e164: null });
    expect(row["closed_at"]).not.toBeNull();
  });

  it("mislykket overføring blir en tilbakeringing med frist", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    await send(speech(mainA, call, "Jeg vil snakke med noen"));
    await send(transferResult(mainA, call, "failed"));
    const row = await session(call);
    expect(row["state"]).toBe("callback_pending");
    expect((row["expires_at"] as Date).getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    expect(row["remote_e164"]).toBe(testNumber(200));
    // Nødord etter en mislykket overføring: nødnumrene, og ingen ny overføring (resultatet ville uansett blitt ignorert i tilbakeringingstilstanden).
    const urgent = await send(speech(mainA, call, "Det brenner"));
    expect(says(urgent)).toContain("110");
    expect(says(urgent)).not.toContain("->");
    expect(await session(call)).toMatchObject({ state: "callback_pending", emergency: true, automation_stopped: true });
  });

  it("mislykket overføring svarer med nød- eller tilbakeringingstekst (aldri tomme instruksjoner), og gjenspilling gir det samme", async () => {
    for (const urgent of [false, true]) {
      const event = incoming(mainA);
      const call = event["provider_call_id"] as string;
      await send(event);
      await send(speech(mainA, call, urgent ? "Hjelp meg, han puster ikke" : "Jeg vil snakke med noen"));
      expect((await session(call))["state"]).toBe("transfer_pending");
      const result = transferResult(mainA, call, "failed");
      const reply = await send(result);
      const instructions = reply.body.instructions ?? [];
      expect(instructions.map((i) => i.kind), String(urgent)).toEqual(["say", "hangup"]);
      expect(says(reply)).toContain("113");
      expect(says(reply)).toContain(urgent ? "Jeg er ikke en nødtjeneste" : "registrert at du ringte");
      expect(says(reply)).not.toContain("->");
      const history = await events(call);
      expect(await send(result)).toEqual(reply);
      expect(await events(call)).toEqual(history);
      expect(await session(call)).toMatchObject({ state: "callback_pending", emergency: urgent });
      await send(status(mainA, call, "completed"));
    }
  });

  it("nummer uten overføring: tilbakeringing, aldri en tom overføring", async () => {
    const event = incoming(smallA);
    const call = event["provider_call_id"] as string;
    await send(event);
    const sent = await send(speech(smallA, call, "Jeg vil snakke med noen"));
    expect(says(sent)).not.toContain("->");
    expect((await session(call))["state"]).toBe("callback_pending");
    const before = await events(call);
    const ended = await send(status(smallA, call, "completed"));
    expect(ended.status).toBe(200);
    expect(ended.body.instructions).toEqual([]);
    expect(await events(call)).toEqual(before);
    expect((await session(call))["state"]).toBe("callback_pending");
  });

  it("nødord: fast nødmelding, overføring til menneske, automatikken stoppet og ytringen lagres ALDRI", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    const marker = "hemmelig-markør-nabo";
    const utterance = `Hjelp, han puster ikke ${marker}`;
    const sent = await send(speech(mainA, call, utterance));
    expect(sent.body.instructions).toEqual([{ kind: "say", text: `${EMERGENCY_TEXT} Jeg setter deg over til et menneske nå.` }, { kind: "transfer", to: mainA.transfer_e164 }]);
    const row = await session(call);
    expect(row).toMatchObject({ state: "transfer_pending", emergency: true, automation_stopped: true });
    const history = await events(call);
    expect(history.map((e) => e["reason_code"])).toContain("emergency_medical");
    const dump = JSON.stringify([await db.adminPool.query("SELECT * FROM telephony_call_sessions"), await db.adminPool.query("SELECT * FROM telephony_call_session_events")].map((r) => r.rows));
    expect(dump).not.toContain(marker);
    expect(dump).not.toContain("puster");
    // En ny ytring i samme samtale går aldri tilbake til automatikken.
    const again = await send(speech(mainA, call, "Takk, alt er bra"));
    expect(again.body.instructions).toEqual([]);
  });

  it("nødord uten overføringsnummer: nødmeldingen og tilbakeringing, og gjentatte nødord er idempotente i tilstand", async () => {
    const event = incoming(smallA);
    const call = event["provider_call_id"] as string;
    await send(event);
    const first = await send(speech(smallA, call, "Det brenner"));
    expect(says(first)).toContain("110");
    expect(says(first)).toContain("hangup");
    await send(speech(smallA, call, "Det brenner fortsatt"));
    expect((await session(call))["state"]).toBe("callback_pending");
    await send(status(smallA, call, "completed"));
  });

  it("overflow: kapasiteten er nådd -> overføring eller tilbakeringing, aldri en ny automatisk samtale", async () => {
    const holder = incoming(smallA);
    await send(holder);
    const second = incoming(smallA);
    const sent = await send(second);
    expect(says(sent)).toContain("Alle linjer er opptatt");
    expect(says(sent)).not.toContain(GREETING);
    const row = await session(second["provider_call_id"] as string);
    expect(row["state"]).toBe("callback_pending");
    expect((await events(second["provider_call_id"] as string)).map((e) => e["event_type"])).toEqual(["received", "overflowed", "callback_requested"]);
    await send(status(smallA, holder["provider_call_id"] as string, "completed"));
    const third = incoming(smallA);
    expect((await send(third)).body.instructions?.[0]).toEqual({ kind: "say", text: GREETING });
    await send(status(smallA, third["provider_call_id"] as string, "completed"));
  });

  it("samtidige innkommende til et nummer med kapasitet 1: nøyaktig én blir aktiv", async () => {
    const calls = [incoming(smallA), incoming(smallA), incoming(smallA)];
    await Promise.all(calls.map((c) => send(c)));
    const states = await Promise.all(calls.map(async (c) => (await session(c["provider_call_id"] as string))["state"]));
    expect(states.filter((s) => s === "active")).toHaveLength(1);
    expect(states.filter((s) => s === "callback_pending")).toHaveLength(2);
    for (const c of calls) await send(status(smallA, c["provider_call_id"] as string, "completed"));
  });

  it("brems på (eller uleselig): ingen automatikk og ingen overføring, men innringeren får nødnummeret og en tilbakeringing", async () => {
    brake = false;
    const event = incoming(mainA);
    const sent = await send(event);
    expect(says(sent)).toContain("113");
    expect(says(sent)).not.toContain("->");
    expect(says(sent)).not.toContain(GREETING);
    expect((await session(event["provider_call_id"] as string))["state"]).toBe("callback_pending");
    // Nødord under brems: ingen overføring.
    brake = true;
    const other = incoming(mainA);
    const call = other["provider_call_id"] as string;
    await send(other);
    brake = false;
    const emergency = await send(speech(mainA, call, "Ambulanse"));
    expect(says(emergency)).not.toContain("->");
    expect(says(emergency)).toContain("113");
  });
});

describe("innkommende uten livstegn", () => {
  it("sveipet gjør en hengende innkommende samtale til en tilbakeringing (aldri «ukjent» og aldri tapt)", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    expect((await session(call))["state"]).toBe("active");
    const later = new TelephonyStore(db.appPool, { retentionDays: 30, clock: () => new Date(Date.now() + 3 * 3_600_000) });
    await sweepTelephony({ store: later, comms: null, provider: "fake" }, A);
    const row = await session(call);
    expect(row["state"]).toBe("callback_pending");
    expect((row["expires_at"] as Date).getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    expect((await events(call)).map((e) => [e["event_type"], e["actor_kind"], e["channel"]]).at(-1)).toEqual(["timed_out", "system", "sweep"]);
  });

  it("en ventende tilbakeringing som ingen utfører utløper: nummeret slettes og oppbevaringsfristen settes", async () => {
    const event = incoming(smallA);
    const call = event["provider_call_id"] as string;
    await send(event);
    await send(speech(smallA, call, "Jeg vil snakke med noen"));
    expect((await session(call))["state"]).toBe("callback_pending");
    const soon = new TelephonyStore(db.appPool, { retentionDays: 30, clock: () => new Date(Date.now() + 13 * 86_400_000) });
    await sweepTelephony({ store: soon, comms: null, provider: "fake" }, A);
    expect((await session(call))["state"]).toBe("callback_pending");
    const later = new TelephonyStore(db.appPool, { retentionDays: 30, clock: () => new Date(Date.now() + 15 * 86_400_000) });
    await sweepTelephony({ store: later, comms: null, provider: "fake" }, A);
    const row = await session(call);
    expect(row).toMatchObject({ state: "expired", end_reason: "callback_expired", remote_e164: null });
    expect(row["retention_until"]).not.toBeNull();
    expect((await events(call)).map((e) => e["event_type"]).at(-1)).toBe("callback_expired");
  });
});

describe("forfalskning, gjenspilling og feil nummer", () => {
  it("forfalsket signatur, gammel tidsstempel og endret innhold avvises uten spor", async () => {
    const before = await sessionCount();
    const event = incoming(mainA);
    expect((await send(event, { secret: "wrong-" + SECRET })).status).toBe(401);
    expect((await send(event, { skewSeconds: -3600 })).status).toBe(401);
    expect((await send(event, { skewSeconds: 3600 })).status).toBe(401);
    expect((await send(event, { tamper: true })).status).toBe(401);
    // Tidsstempelet er del av MAC-en: en avlyttet, gammel forespørsel kan ikke friskes opp med nytt tidsstempel.
    const captured = Buffer.from(JSON.stringify(event));
    const old = signFakeWebhook(SECRET, captured, new Date(Date.now() - 3_600_000));
    const refreshed = { ...old, "x-telephony-timestamp": String(Math.floor(Date.now() / 1000)) };
    expect((await service.handle({ headers: refreshed, rawBody: captured })).status).toBe(401);
    expect((await service.handle({ headers: {}, rawBody: Buffer.from(JSON.stringify(event)) })).status).toBe(401);
    expect((await send({ type: "incoming_call", event_id: id("evt") })).status).toBe(400);
    expect((await send({ ...event, extra: "felt" })).status).toBe(400);
    expect((await service.handle({ headers: {}, rawBody: Buffer.alloc(300_000) })).status).toBe(413);
    expect(await sessionCount()).toBe(before);
  });

  it("en for stor kropp avvises (413) før signaturen vurderes og uten spor", async () => {
    const before = await sessionCount();
    expect((await service.handle({ headers: {}, rawBody: Buffer.alloc(MAX_WEBHOOK_BYTES + 1, 32) })).status).toBe(413);
    expect(await sessionCount()).toBe(before);
  });

  it("uten hemmelighet, eller med en for kort, er ruten død (503), ikke åpen", async () => {
    for (const secret of [null, "", "x".repeat(MIN_WEBHOOK_SECRET_CHARS - 1)]) {
      const closed = new InboundService({ store, adapter, graph, secrets: { get: async () => secret }, brakeClear: async () => true, tenants: [A, B] });
      const rawBody = Buffer.from(JSON.stringify(incoming(mainA)));
      expect((await closed.handle({ headers: signFakeWebhook(secret ?? "", rawBody, new Date()), rawBody })).status).toBe(503);
    }
    const exact = "y".repeat(MIN_WEBHOOK_SECRET_CHARS);
    const open = new InboundService({ store, adapter, graph, secrets: { get: async () => exact }, brakeClear: async () => true, tenants: [A, B] });
    const rawBody = Buffer.from(JSON.stringify(incoming(mainA)));
    expect((await open.handle({ headers: signFakeWebhook(exact, rawBody, new Date()), rawBody })).status).toBe(200);
  });

  it("samme leveranse igjen gir samme svar uten ny virkning; annet innhold under samme id avvises", async () => {
    const event = incoming(mainA);
    const first = await send(event);
    const history = await events(event["provider_call_id"] as string);
    const replayed = await send(event);
    expect(replayed).toEqual(first);
    expect(await events(event["provider_call_id"] as string)).toEqual(history);
    const conflicting = await send({ ...event, remote_number: testNumber(299) });
    expect(conflicting.status).toBe(409);
    expect(conflicting.body.error).toBe("telephony_event_conflict");
    // Samme anrop, ny hendelses-id: ingen ny sesjon.
    const before = await sessionCount();
    const again = await send({ ...event, event_id: id("evt") });
    expect(again.body.instructions).toEqual([]);
    expect(await sessionCount()).toBe(before);
  });

  it("gjenspilt eller gjentatt incoming_call med bremsen på gir aldri lytting, men brems-meldingen; uten brems er svaret som før", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    const first = await send(event);
    const history = await events(call);
    brake = false;
    for (const delivery of [event, { ...event, event_id: id("evt") }]) {
      const reply = await send(delivery);
      expect(reply.status).toBe(200);
      expect((reply.body.instructions ?? []).map((i) => i.kind)).toEqual(["say", "hangup"]);
      expect(says(reply)).toContain("satt på pause");
      expect(says(reply)).toContain("113");
    }
    expect(await events(call)).toEqual(history);
    brake = true;
    expect(await send(event)).toEqual(first);
    await send(status(mainA, call, "completed"));
  });

  it("en gjenspilt hendelse etter at nummeret er tilbakekalt instruerer aldri en ny overføring", async () => {
    const number = await register(A, "p-a", "business", testNumber(105), testNumber(106), 5);
    const event = incoming(number);
    await send(event);
    const handoff = speech(number, event["provider_call_id"] as string, "Jeg vil snakke med noen");
    expect(says(await send(handoff))).toContain(`->${number.transfer_e164}`);
    await store.tx(A, ["business"], (c) => store.revokeNumber(c, A, number.number_id));
    const again = await send(handoff);
    expect(again.status).toBe(200);
    expect(says(again)).not.toContain("->");
  });

  it("tilbakekalt mens anropet venter på nummerlåsen: legg på, ingen sesjon", async () => {
    const number = await register(A, "p-a", "business", testNumber(107), testNumber(108), 5);
    const holder = await db.adminPool.connect();
    const before = await sessionCount();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 223))", [`telephony:${A}:number:${number.number_id}`]);
      await holder.query("UPDATE telephony_numbers SET status = 'revoked' WHERE number_id = $1", [number.number_id]);
      const pending = send(incoming(number));
      // Vent til anropet faktisk står og venter på låsen (det har da allerede funnet nummeret som aktivt).
      let waiting = 0;
      for (let attempt = 0; attempt < 200 && waiting === 0; attempt += 1) {
        await new Promise((r) => setTimeout(r, 25));
        waiting = ((await db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0] as { n: number }).n;
      }
      expect(waiting).toBeGreaterThan(0);
      await holder.query("COMMIT");
      const reply = await pending;
      expect(reply.body.instructions).toEqual([{ kind: "hangup" }]);
      expect(await sessionCount()).toBe(before);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("samtidige duplikater av samme anrop gir én sesjon", async () => {
    const event = incoming(mainA);
    const replies = await Promise.all([send(event), send(event), send(event)]);
    expect(new Set(replies.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_call_sessions WHERE provider_call_id = $1", [event["provider_call_id"]])).rows[0]).toEqual({ n: 1 });
  });

  it("en oppfølgingshendelse kan ikke flyttes til et annet nummer (eller en annen tenant)", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    const moved = await send(speech(mainB, call, "Jeg har et spørsmål om fakturaen"));
    expect(moved.status).toBe(409);
    expect((await session(call))["state"]).toBe("active");
    expect((await send(speech(mainA, "ukjent-anrop", "Hei"))).status).toBe(404);
    // Nødord på en inkonsistent hendelse: innringeren får likevel nødnumrene, men samtalen flyttes ikke og ingenting endres.
    const before = await events(call);
    const urgent = await send(speech(mainB, call, "Hjelp meg"));
    expect(urgent.status).toBe(200);
    expect(says(urgent)).toContain("113");
    expect(says(urgent)).not.toContain("->");
    expect((await session(call))["state"]).toBe("active");
    expect(await events(call)).toEqual(before);
  });

  it("nødord når lagringen er nede: innringeren får nødnumrene; annen tale feiler lukket", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    const warnings: Record<string, unknown>[] = [];
    const broken = Object.create(store) as TelephonyStore;
    broken.txAllSpaces = async () => {
      throw new Error("db_down");
    };
    const degraded = new InboundService({ store: broken, adapter, graph, secrets: { get: async () => SECRET }, brakeClear: async () => true, tenants: [A, B], warn: (e) => void warnings.push(e) });
    const request = (utterance: string): { headers: Record<string, string>; rawBody: Buffer } => {
      const rawBody = Buffer.from(JSON.stringify(speech(mainA, call, utterance)));
      return { headers: signFakeWebhook(SECRET, rawBody, new Date()), rawBody };
    };
    const reply = await degraded.handle(request("Det brenner, ring brannvesenet"));
    expect(reply.status).toBe(200);
    expect(reply.body).toContain("110");
    expect(warnings.map((w) => w["msg"])).toEqual(["telephony_emergency_not_recorded"]);
    await expect(degraded.handle(request("Når åpner dere i morgen"))).rejects.toThrow("db_down");
  });

  it("organisasjonens skrivesperre gjelder webhooken: ingen sesjon skrives, men nødord får fortsatt nødnumrene", async () => {
    const existing = incoming(mainA);
    const call = existing["provider_call_id"] as string;
    await send(existing);
    setOrgDirectWritePort({ pool: db.appPool, gate: async () => ({ denied: true, reason: "org_write_denied:suspended" }) });
    try {
      const before = await sessionCount();
      const incomingRaw = Buffer.from(JSON.stringify(incoming(mainA)));
      await expect(service.handle({ headers: signFakeWebhook(SECRET, incomingRaw, new Date()), rawBody: incomingRaw })).rejects.toThrow(OrgDirectWriteDeniedError);
      const plain = Buffer.from(JSON.stringify(speech(mainA, call, "Kan noen ringe meg tilbake")));
      await expect(service.handle({ headers: signFakeWebhook(SECRET, plain, new Date()), rawBody: plain })).rejects.toThrow(OrgDirectWriteDeniedError);
      const urgent = await send(speech(mainA, call, "Jeg får ikke puste"));
      expect(urgent.status).toBe(200);
      expect(says(urgent)).toContain("113");
      expect(await sessionCount()).toBe(before);
      expect((await session(call))["state"]).toBe("active");
    } finally {
      setOrgDirectWritePort(undefined);
    }
  });

  it("legger på før overføring = tilbakeringing; status etter terminal gjør ingenting", async () => {
    const event = incoming(mainA);
    const call = event["provider_call_id"] as string;
    await send(event);
    await send(status(mainA, call, "no_answer"));
    expect((await session(call))["state"]).toBe("callback_pending");
    const before = await events(call);
    await send(status(mainA, call, "completed"));
    await send(transferResult(mainA, call, "completed"));
    expect(await events(call)).toEqual(before);
  });
});
