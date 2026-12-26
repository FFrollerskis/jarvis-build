import { createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * CO-07: Google Contacts (FakeWorld People API) -> identiteter i Conversation Graph -> møtetranskript (eier, attest) -> foreslåtte forpliktelser -> oppfølging, og en signert
 * innkommende SMS fra den synkede kontakten løses til samme identitet før svarsveipet lager en oppfølging. Alt mot den ekte api-prosessen og ekte Postgres (RLS).
 *
 * Bevist: kontaktene lenkes (kun lesekall), møtedeltakeren får kontakten som kandidat og bekreftes av eieren, transkripteksten lagres ikke, en godtatt forpliktelse blir
 * en oppfølging med ubetrodd-merket utdrag (én gang), og innboksen bærer identiteten. Ikke bevist: lydtranskripsjon (ikke koblet), skriving til minne (ingen kobling: møter gir
 * forslag og oppfølginger), ekte Google-oppførsel. Nøkler og hemmeligheter er komponert i kjøretid; numre, adresser og verter er syntetiske.
 */
const flow = defineFlow("CO-07");

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const CLIENT_ID = `sys-client-${hex(6)}`;
const CLIENT_SECRET = `sys-secret-${hex(12)}`;
const CONTACTS_REFRESH = `sys-refresh-contacts-${hex(12)}`;
const TWILIO_TOKEN = `sys-tw-${hex(16)}`;
const PEPPER = `sys-pepper-${hex(24)}`;
const BASE = "https://hooks.sys.invalid";
const SMS_ACCOUNT = "+4700000000";
const CONTACT_PHONE = "+4700000011";
const CONTACT_EMAIL = "kontakt@sys.invalid";
const CONTACT_NAME = "Sys Kontakt";
const MARKER = `syscom${hex(5)}`;
const SENTENCE = "Jeg skal sende tilbudet innen 15. mars 2027.";
const TRANSCRIPT = [
  "Tittel: Statusmøte sys", "Dato: 2027-01-12T10:00:00Z", `Deltakere: ${CONTACT_NAME}, Sys Eier`, "",
  `00:01 Sys Eier: ${SENTENCE}`, `00:09 ${CONTACT_NAME}: Det passer fint, referansen er ${MARKER}.`
].join("\n");
const SWEEP_MS = 30 * 60_000;

const twilioForm = (): string => new URLSearchParams({ MessageSid: `SM${hex(16)}`, From: CONTACT_PHONE, To: SMS_ACCOUNT, Body: "Har du fått sendt det?" }).toString();
const twilioHeaders = (body: string): Record<string, string> => {
  const params = [...new URLSearchParams(body).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const base = params.reduce((acc, [k, v]) => acc + k + v, `${BASE}/webhooks/comms/twilio`);
  return { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": createHmac("sha1", TWILIO_TOKEN).update(base).digest("base64") };
};

interface Actor {
  readonly tenant: TenantSeed;
  readonly device: OwnerDevice;
  readonly grant: string;
}

describe(`${flow.id} kontakter, møtetranskript til forpliktelser og svarsveip koblet gjennom identitetene`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let ownerActor: Actor;
  let bActor: Actor;
  let identityId = "";
  let meetingId = "";

  const act = (actor: Actor, action: string, parameters: Record<string, unknown>): Promise<HttpResult> => actor.device.post("/comms/action", { grant_token: actor.grant, action, parameters });
  const dataOf = <T>(res: HttpResult): T => (res.body as { data: T }).data;
  const rows = (table: string, tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of(table, tenant.tenantId);
  const followups = (): Promise<Row[]> => rows("business_followups");
  const runtimeRows = (tenant: TenantSeed, table: string): Promise<Row[]> =>
    system.db.asTenant(tenant.tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'personal,business,project,shared', true)");
      return (await client.query(`SELECT * FROM ${table}`)).rows as Row[];
    });

  async function actorFor(tenant: TenantSeed, deviceId: string): Promise<Actor> {
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId, kind: "web_browser" });
    return { tenant, device, grant: await device.authorize({ channel: "web", memorySpace: "business" }) };
  }

  beforeAll(async () => {
    system = await System.create({ label: "co07" });
    for (const [name, value] of [["google_client_secret", CLIENT_SECRET], ["google_refresh_contacts", CONTACTS_REFRESH], ["twilio_token", TWILIO_TOKEN], ["comms_pepper", PEPPER]] as const) system.scanner.addCanary(name, value);
    system.vendors.google.expectOAuth({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: CONTACTS_REFRESH });
    system.vendors.google.setContacts(
      { resourceName: "people/c1001", name: CONTACT_NAME, phones: [CONTACT_PHONE], emails: [CONTACT_EMAIL] },
      { resourceName: "people/c1002", name: "Sys Uten", organization: "Sys AS" }
    );
    owner = system.db.owner;
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_COMMS_OUTBOUND: "on",
        JARVIS_COMMS_CHANNELS: "sms",
        JARVIS_COMMS_CONTENT_PEPPER: PEPPER,
        JARVIS_COMMS_CONTACTS: "on",
        JARVIS_COMMS_MEETINGS: "on",
        JARVIS_COMMS_WEBHOOKS: "twilio",
        JARVIS_COMMS_TENANT_ID: owner.tenantId,
        JARVIS_COMMS_PUBLIC_BASE_URL: BASE,
        JARVIS_TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
        JARVIS_COMMS_REPLY_SWEEP: "on",
        JARVIS_COMMS_REPLY_AFTER_HOURS: "1",
        JARVIS_GOOGLE_CLIENT_ID: CLIENT_ID,
        JARVIS_GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
        JARVIS_GOOGLE_CONTACTS_TOKEN: CONTACTS_REFRESH,
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    tenantB = await system.db.addTenant("b");
    // Harnessen oppretter bare det personlige rommet; kontakter, møter og innboks ligger i `business`.
    for (const [index, tenant] of [owner, tenantB].entries()) {
      await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business') ON CONFLICT DO NOTHING", [`business-sys-co07-${index}`, tenant.tenantId]);
    }
    ownerActor = await actorFor(owner, "dev-co07-owner");
    bActor = await actorFor(tenantB, "dev-co07-b");
  }, 90_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("kontaktsynk: én side Google-kontakter lenkes til identiteter (kun lesekall), kontakten uten identifikator hoppes over", async () => {
    const res = await act(ownerActor, "contacts_sync", {});
    expect(res.status, res.text).toBe(200);
    expect(dataOf<Record<string, unknown>>(res)).toMatchObject({ scanned: 2, linked_identifiers: 2, contacts_without_identifier: 1, contacts_failed: 0, contacts_conflict: 0, next_page_token: null });
    const lines = await system.startupFailures();
    for (const ref of ["JARVIS_GOOGLE_CLIENT_ID", "JARVIS_GOOGLE_CLIENT_SECRET"]) {
      expect(lines.filter((line) => line.includes('"msg":"credential_env_fallback_deprecated"') && line.includes(`"ref":"${ref}"`)), ref).not.toEqual([]);
      system.allowStderr({ msg: "credential_env_fallback_deprecated", match: { ref }, reason: "Google-klienten leses fra miljøet i harnessen (intet hvelv), og leseren logger det som utfaset (kun referansenavnet)" });
    }
    const identities = await rows("conversation_identities");
    expect(identities.map((r) => [r["display_name"], r["memory_space_id"], r["status"]])).toEqual([[CONTACT_NAME, "business", "active"]]);
    identityId = String(identities[0]?.["identity_id"]);
    const links = await rows("conversation_channel_links");
    expect(links.map((r) => [r["channel"], r["channel_identifier"], r["identity_id"], r["status"]]).sort()).toEqual([["email", CONTACT_EMAIL, identityId, "active"], ["phone", CONTACT_PHONE, identityId, "active"]]);
    const google = system.world.requests("google");
    expect(google.filter((r) => r.method !== "GET" && r.originalHost !== "oauth2.googleapis.com")).toEqual([]);
    expect(google.filter((r) => r.originalHost === "people.googleapis.com").map((r) => r.path)).toEqual(["/v1/people/me/connections"]);
  }, 60_000);

  flow.negative("uten eierens attest på rettslig grunnlag behandles ikke transkriptet, og ingenting lagres", async () => {
    const res = await act(ownerActor, "meeting_ingest_text", { format: "txt", text: TRANSCRIPT, attest_legal_basis: false });
    expect([res.status, res.body], res.text).toEqual([403, expect.objectContaining({ error: "tool_denied", reason: "invalid_parameters" })]);
    expect(res.text).not.toContain(MARKER);
    expect(await rows("comms_meetings")).toEqual([]);
    expect(await rows("comms_meeting_commitments")).toEqual([]);
  }, 60_000);

  flow.step("transkriptet gir møte, deltakere (kontakten som kandidat) og én foreslått forpliktelse; teksten lagres ikke", async () => {
    const res = await act(ownerActor, "meeting_ingest_text", { format: "txt", text: TRANSCRIPT, attest_legal_basis: true });
    expect(res.status, res.text).toBe(200);
    const summary = dataOf<Record<string, unknown>>(res);
    expect(summary).toMatchObject({ deduplicated: false, source: "text_transcript", title: "Statusmøte sys", segment_count: 2, participants: 2, participants_resolved: 0, commitments_proposed: 1 });
    meetingId = String(summary["meeting_id"]);
    const meetings = await rows("comms_meetings");
    expect(meetings).toHaveLength(1);
    expect(meetings[0]).toMatchObject({ memory_space_id: "business", legal_basis_attested: true, person_id: owner.personId, segment_count: 2 });
    const participants = await rows("comms_meeting_participants");
    expect(participants.map((p) => [p["display_name"], p["resolution"], p["candidate_identity_id"], p["identity_id"]]).sort()).toEqual(
      [["Sys Eier", "unresolved", null, null], [CONTACT_NAME, "candidate", identityId, null]].sort());
    const commitments = await rows("comms_meeting_commitments");
    expect(commitments).toHaveLength(1);
    expect(commitments[0]).toMatchObject({ commitment_text: SENTENCE, status: "proposed", followup_id: null });
    expect(new Date(commitments[0]?.["due_at"] as string).toISOString()).toBe("2027-03-15T12:00:00.000Z");
    for (const table of ["comms_meetings", "comms_meeting_participants", "comms_meeting_commitments", "audit_events"]) expect(JSON.stringify(await rows(table)), table).not.toContain(MARKER);
  }, 60_000);

  flow.step("eieren bekrefter deltakeren og godtar forpliktelsen: én oppfølging med ubetrodd-merket utdrag, også når den godtas to ganger", async () => {
    const participant = (await rows("comms_meeting_participants")).find((p) => p["display_name"] === CONTACT_NAME) as Row;
    const confirmed = await act(ownerActor, "meeting_confirm_participant", { meeting_id: meetingId, participant_ref: participant["participant_ref"], identity_id: identityId });
    expect(confirmed.status, confirmed.text).toBe(200);
    expect((await rows("comms_meeting_participants")).find((p) => p["display_name"] === CONTACT_NAME)).toMatchObject({ resolution: "owner_confirmed", identity_id: identityId, confirmed_by_person_id: owner.personId });
    const commitmentId = String((await rows("comms_meeting_commitments"))[0]?.["commitment_id"]);
    const accepted = await act(ownerActor, "meeting_decide_commitment", { commitment_id: commitmentId, decision: "accept" });
    expect(accepted.status, accepted.text).toBe(200);
    expect(dataOf<Record<string, unknown>>(accepted)).toMatchObject({ status: "accepted", due_source: "transcript", already_decided: false });
    const again = await act(ownerActor, "meeting_decide_commitment", { commitment_id: commitmentId, decision: "accept" });
    expect(again.status, again.text).toBe(200);
    const created = await followups();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ memory_space_id: "business", status: "open", owner_person_id: owner.personId, idempotency_key: `meeting-commitment:${commitmentId}` });
    expect(String(created[0]?.["title"])).toContain("ubetrodd utdrag");
    expect(String(created[0]?.["next_action"])).toContain(SENTENCE);
    expect((await rows("comms_meeting_commitments"))[0]).toMatchObject({ status: "accepted", followup_id: created[0]?.["followup_id"] });
  }, 60_000);

  flow.step("en signert SMS fra den synkede kontakten løses til identiteten, og ubesvart etter fristen lager svarsveipet en oppfølging", async () => {
    const authorized = await act(ownerActor, "authorize_account", { channel: "sms", account_ref: SMS_ACCOUNT, provider: "twilio" });
    expect(authorized.status, authorized.text).toBe(200);
    const body = twilioForm();
    const res = await fetch(`${api.baseUrl}/webhooks/comms/twilio`, { method: "POST", headers: twilioHeaders(body), body });
    expect(res.status, await res.text()).toBe(200);
    const inbound = await rows("comms_inbound_events");
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toMatchObject({ channel: "sms", identity_id: identityId, memory_space_id: "business" });
    await system.db.adminPool.query("UPDATE comms_inbound_events SET received_at = now() - interval '2 hours'");
    expect((await api.proc.fireIntervals(SWEEP_MS)).errors).toBe(0);
    const created = await until("svaroppfølgingen", async () => {
      const found = (await followups()).filter((f) => f["idempotency_key"] === `reply-pending:${String(inbound[0]?.["event_id"])}`);
      return found.length > 0 ? found : undefined;
    }, 30_000, 200);
    expect(created).toHaveLength(1);
    expect(String(created[0]?.["title"])).toContain("Svar på melding (SMS)");
    expect(await followups()).toHaveLength(2);
  }, 60_000);

  flow.tenantProbe("tenant B ser verken møtene eller identitetene, og ingen rad hører til B", async () => {
    const res = await act(bActor, "meeting_list", {});
    expect([res.status, res.body], res.text).toEqual([403, expect.objectContaining({ error: "owner_required" })]);
    for (const table of ["comms_meetings", "comms_meeting_participants", "comms_meeting_commitments", "conversation_identities", "conversation_channel_links", "comms_inbound_events", "business_followups"]) {
      expect(await rows(table, tenantB), table).toEqual([]);
      expect(await runtimeRows(tenantB, table), table).toEqual([]);
      expect((await runtimeRows(owner, table)).length, table).toBeGreaterThan(0);
    }
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "sessions"]) expect(report.proven, table).toContain(table);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 60_000);
});
