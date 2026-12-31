import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConversationGraphService } from "@jarvis/conversation-graph";
import { FakeTelephonyAdapter, TELEPHONY_WEBHOOK_SECRET_REF, signFakeWebhook } from "../src/adapter.ts";
import { AdminService } from "../src/admin.ts";
import type { TelephonyContext } from "../src/context.ts";
import { InboundService } from "../src/inbound.ts";
import { TelephonyStore } from "../src/store.ts";
import { seedTenants, startTelephonyDb, testNumber, type TelephonyDb } from "./support/db.ts";

/**
 * WP-JX5a: eierens administrasjon mot ekte Postgres. Akseptanse: ingen overføringssløyfe, et tjenestenummer kan aldri flyttes til et annet nummer, et annet rom eller en annen tenant ser og endrer ingenting,
 * og en retting av innringerens identitet gir kun et hint (aldri tilgang).
 */
const A = "jx5a-adm-a";
const B = "jx5a-adm-b";
const SECRET = "s".repeat(40);
const NOW = Date.parse("2027-01-13T10:00:00Z");
const clock = (): Date => new Date(NOW);

let db: TelephonyDb;
let store: TelephonyStore;
let admin: AdminService;
let graph: ConversationGraphService;
let inbound: InboundService;

const owner = (tenantId: string, space: TelephonyContext["space"] = "business"): TelephonyContext => ({ tenantId, space, actor: { person_id: `p-${tenantId}`, session_id: `s-${tenantId}` } });
let numbers = 7000;
const next = (): string => testNumber((numbers += 1));

beforeAll(async () => {
  db = await startTelephonyDb("jx5a-adm");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: `p-${A}` }, { tenant_id: B, person_id: `p-${B}` }]);
  store = new TelephonyStore(db.appPool, { retentionDays: 30, clock });
  graph = new ConversationGraphService(db.appPool);
  // A er eierens eneste tenant her; B er en annen tenant. Flere eier-tenants prøves i egen blokk nedenfor.
  admin = new AdminService(store, graph, [A]);
  inbound = new InboundService({ store, adapter: new FakeTelephonyAdapter(), graph, secrets: { get: async (ref) => (ref === TELEPHONY_WEBHOOK_SECRET_REF ? SECRET : null) }, brakeClear: async () => true, tenants: [A, B] });
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 60_000);

async function ring(serviceNumber: string, remote: string, providerCallId: string): Promise<string> {
  const raw = Buffer.from(JSON.stringify({ type: "incoming_call", event_id: `ev-${providerCallId}`, provider_call_id: providerCallId, service_number: serviceNumber, remote_number: remote }));
  expect((await inbound.handle({ headers: signFakeWebhook(SECRET, raw, clock()), rawBody: raw })).status).toBe(200);
  return String((await db.adminPool.query("SELECT call_id FROM telephony_call_sessions WHERE provider_call_id = $1", [providerCallId])).rows[0].call_id);
}

describe("tjenestenumre", () => {
  it("normaliserer, har kapasitet 1 som standard og avviser ugyldige numre uten å gjenta verdien", async () => {
    const e164 = next();
    const created = await admin.configureNumber(owner(A), { e164: `${e164.slice(0, 3)} ${e164.slice(3, 5)} ${e164.slice(5)}` });
    expect(created).toMatchObject({ e164, transfer_e164: null, max_active_inbound: 1, status: "active" });
    await expect(admin.configureNumber(owner(A), { e164: "12345678" })).rejects.toThrow("telephony_number_invalid");
    await expect(admin.configureNumber(owner(A), { e164: next(), transfer_e164: "ikke et nummer" })).rejects.toThrow("telephony_number_invalid");
    await expect(admin.configureNumber(owner(A), {})).rejects.toThrow("telephony_number_required");
  });

  it("ingen overføringssløyfe: ikke til seg selv, ikke til et av tenantens egne numre (heller ikke i et annet rom), og et overføringsmål blir aldri tjenestenummer", async () => {
    const self = next();
    await expect(admin.configureNumber(owner(A), { e164: self, transfer_e164: self })).rejects.toThrow("telephony_transfer_is_own_number");
    const other = next();
    await admin.configureNumber(owner(A, "personal"), { e164: other });
    await expect(admin.configureNumber(owner(A), { e164: next(), transfer_e164: other })).rejects.toThrow("telephony_transfer_is_own_number");
    const target = next();
    const service = await admin.configureNumber(owner(A), { e164: next(), transfer_e164: target });
    await expect(admin.configureNumber(owner(A, "personal"), { e164: target })).rejects.toThrow("telephony_number_is_transfer_target");
    await expect(admin.configureNumber(owner(A), { number_id: service.number_id, transfer_e164: service.e164 })).rejects.toThrow("telephony_transfer_is_own_number");
    // En annen tenants numre er ikke «egne».
    const theirs = next();
    await admin.configureNumber(owner(B), { e164: theirs });
    await expect(admin.configureNumber(owner(A), { e164: next(), transfer_e164: theirs })).resolves.toMatchObject({ status: "active" });
  });

  it("samme nummer kan ikke stå to steder; e164 er uforanderlig; tilbakekalt nummer kan registreres på nytt", async () => {
    const e164 = next();
    const created = await admin.configureNumber(owner(A), { e164, max_active_inbound: 3 });
    await expect(admin.configureNumber(owner(A, "personal"), { e164 })).rejects.toThrow("telephony_number_in_use");
    await expect(admin.configureNumber(owner(B), { e164 })).rejects.toThrow("telephony_number_in_use");
    await expect(admin.configureNumber(owner(A), { number_id: created.number_id, e164: next() })).rejects.toThrow("telephony_number_is_immutable");
    // Samme e164 uten id = oppdatering av den samme raden; utelatte felt beholdes.
    const updated = await admin.configureNumber(owner(A), { e164, transfer_e164: next() });
    expect(updated).toMatchObject({ number_id: created.number_id, max_active_inbound: 3 });
    expect((await admin.configureNumber(owner(A), { number_id: created.number_id, transfer_e164: null })).transfer_e164).toBeNull();
    // Id-en alene gir aldri endring fra et annet rom eller en annen tenant.
    await expect(admin.configureNumber(owner(A, "personal"), { number_id: created.number_id, max_active_inbound: 9 })).rejects.toThrow("telephony_number_not_found");
    await expect(admin.configureNumber(owner(B), { number_id: created.number_id, max_active_inbound: 9 })).rejects.toThrow("telephony_number_not_found");
    await expect(admin.revokeNumber(owner(B), created.number_id)).rejects.toThrow("telephony_number_not_found");
    await expect(admin.revokeNumber(owner(A, "personal"), created.number_id)).rejects.toThrow("telephony_number_not_found");
    expect(await admin.revokeNumber(owner(A), created.number_id)).toMatchObject({ status: "revoked" });
    // Stopp er idempotent: en gjentatt (eller samtidig) tilbakekalling er allerede i ønsket tilstand, men kun for eierens eget nummer.
    expect(await Promise.all([admin.revokeNumber(owner(A), created.number_id), admin.revokeNumber(owner(A), created.number_id)])).toMatchObject([{ status: "revoked" }, { status: "revoked" }]);
    await expect(admin.revokeNumber(owner(B), created.number_id)).rejects.toThrow("telephony_number_not_found");
    await expect(admin.revokeNumber(owner(A, "personal"), created.number_id)).rejects.toThrow("telephony_number_not_found");
    await expect(admin.configureNumber(owner(A), { number_id: created.number_id, max_active_inbound: 2 })).rejects.toThrow("telephony_number_not_found");
    const again = await admin.configureNumber(owner(A), { e164 });
    expect(again.number_id).not.toBe(created.number_id);
  });

  it("samtidige motstridende registreringer kan ikke danne en sløyfe", async () => {
    for (let round = 0; round < 8; round += 1) {
      const x = next();
      const y = next();
      await Promise.allSettled([admin.configureNumber(owner(A), { e164: x, transfer_e164: y }), admin.configureNumber(owner(A), { e164: y, transfer_e164: x })]);
      const loops = (await db.adminPool.query(
        "SELECT count(*)::int AS n FROM telephony_numbers n JOIN telephony_numbers m ON m.tenant_id = n.tenant_id AND m.e164 = n.transfer_e164 AND m.status = 'active' WHERE n.tenant_id = $1 AND n.status = 'active'", [A])).rows[0];
      expect(loops, `runde ${round}`).toEqual({ n: 0 });
    }
  });

  it("lister kun egne numre i eget rom", async () => {
    const mine = await admin.listNumbers(owner(A), 200);
    expect(mine.length).toBeGreaterThan(0);
    const theirs = (await admin.listNumbers(owner(B), 200)).map((n) => n.number_id);
    for (const n of mine) expect(theirs).not.toContain(n.number_id);
    const personal = (await admin.listNumbers(owner(A, "personal"), 200)).map((n) => n.number_id);
    for (const n of mine) expect(personal).not.toContain(n.number_id);
  });
});

describe("flere eier-tenants: egne numre og løkker gjelder alle", () => {
  let owners: AdminService;
  beforeAll(() => {
    owners = new AdminService(store, graph, [A, B]);
  });

  it("et overføringsmål kan ikke være et nummer i en annen eier-tenant, og et overføringsmål blir aldri tjenestenummer i en annen", async () => {
    const theirs = next();
    await owners.configureNumber(owner(B, "personal"), { e164: theirs });
    await expect(owners.configureNumber(owner(A), { e164: next(), transfer_e164: theirs })).rejects.toThrow("telephony_transfer_is_own_number");
    const target = next();
    const created = await owners.configureNumber(owner(A), { e164: next(), transfer_e164: target });
    await expect(owners.configureNumber(owner(B), { e164: target })).rejects.toThrow("telephony_number_is_transfer_target");
    // Kontrollene leser på tvers, men raden havner fortsatt i egen tenant.
    expect((await db.adminPool.query("SELECT tenant_id, memory_space_id FROM telephony_numbers WHERE number_id = $1", [created.number_id])).rows[0]).toEqual({ tenant_id: A, memory_space_id: "business" });
  });

  it("samme lås på tvers: registrering i en tenant venter på en pågående registrering i en annen", async () => {
    const holder = await db.adminPool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 223))", [`telephony:${A}:numbers`]);
      let done = false;
      const pending = owners.configureNumber(owner(B), { e164: next() }).then(() => { done = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(done, "B venter på A sin nummerlås").toBe(false);
      await holder.query("COMMIT");
      await pending;
      expect(done).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("samtidige motstridende registreringer i to eier-tenants danner aldri en sløyfe", async () => {
    for (let round = 0; round < 8; round += 1) {
      const x = next();
      const y = next();
      const outcomes = await Promise.allSettled([owners.configureNumber(owner(A), { e164: x, transfer_e164: y }), owners.configureNumber(owner(B), { e164: y, transfer_e164: x })]);
      // Nøyaktig én av dem får registrere seg; den andre avvises (y er da et overføringsmål, eller x et eget nummer).
      expect(outcomes.filter((o) => o.status === "fulfilled"), `runde ${round}`).toHaveLength(1);
      expect((await db.adminPool.query("SELECT count(*)::int AS n FROM telephony_numbers WHERE e164 = ANY($1) AND status = 'active'", [[x, y]])).rows[0], `runde ${round}`).toEqual({ n: 1 });
    }
  });
});

describe("samtaler: les, avbryt, avklar, rett identitet", () => {
  it("en annen tenant eller et annet rom kan verken lese, avbryte, avklare eller rette; retting setter kun et hint", async () => {
    const service = await admin.configureNumber(owner(A), { e164: next(), max_active_inbound: 5 });
    const remote = next();
    const callId = await ring(service.e164, remote, "adm-call-1");
    for (const stranger of [owner(B), owner(A, "personal")]) {
      await expect(admin.getCall(stranger, callId)).rejects.toThrow("telephony_call_not_found");
      await expect(admin.cancel(stranger, callId)).rejects.toThrow("telephony_call_not_found");
      await expect(admin.close(stranger, callId, "failed")).rejects.toThrow("telephony_call_not_found");
      await expect(admin.correctCallerMatch(stranger, callId, null)).rejects.toThrow("telephony_call_not_found");
      expect((await admin.listCalls(stranger, {})).map((c) => c.call_id)).not.toContain(callId);
    }
    await expect(admin.cancel(owner(A), callId)).rejects.toThrow("telephony_call_not_cancelable");
    await expect(admin.close(owner(A), callId, "completed")).rejects.toThrow("telephony_call_not_closable");

    const link = await graph.linkChannelIdentity(A, "business", { channel: "phone", channel_identifier: next(), confidence: 1, match_method: "manual", display_name: "Kontakt" });
    const foreign = await graph.linkChannelIdentity(B, "business", { channel: "phone", channel_identifier: next(), confidence: 1, match_method: "manual", display_name: "Fremmed" });
    await expect(admin.correctCallerMatch(owner(A), callId, foreign.identity_id)).rejects.toThrow("telephony_identity_not_found");
    await expect(admin.correctCallerMatch(owner(A), callId, "cid_finnes_ikke")).rejects.toThrow("telephony_identity_not_found");
    const corrected = await admin.correctCallerMatch(owner(A), callId, link.identity_id);
    expect(corrected).toMatchObject({ identity_id: link.identity_id, identity_confidence: "owner_corrected" });
    expect(await admin.correctCallerMatch(owner(A), callId, link.identity_id)).toMatchObject({ version: corrected.version });
    const full = await admin.getCall(owner(A), callId);
    expect(full.events.map((e) => e.event_type)).toContain("caller_match_corrected");
    expect(JSON.stringify(full.call)).not.toContain(remote);
    expect(full).not.toHaveProperty("remote_number");
    expect(await admin.correctCallerMatch(owner(A), callId, null)).toMatchObject({ identity_id: null, identity_confidence: "owner_corrected" });
  });
});
