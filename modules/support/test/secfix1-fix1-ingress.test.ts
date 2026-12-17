import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type ClassDNotifier, type ToolTransport } from "@jarvis/tool-gateway";
import { BusinessService } from "@jarvis/business";
import { SupportService } from "../src/service.ts";
import { SupportTransport } from "../src/transport.ts";
import { SupportEmailService } from "../src/email-ingress.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F5): støtte-inngangen kobler en sak til en kontakt etter SAMME regel som kontakt-treffene på tidslinjen: innkommende e-post gir kun avsenderen (From) som kandidat, To/Cc gir kun treff for en utgående
 * e-post (leverandørens SENT-signal). En ukjent avsender med en kjent kunde i Cc skal IKKE sette `ticket.contact_id` (da regnes kundens e-post som «på saken» for svar). Ekte Postgres og ToolGateway; kun e-postleveransen er en fake.
 */
const TENANT = "tenant-secfix1-ingress";
const ACCOUNT = "konto-ingress@example.test";
const INBOX = "support-ingress@example.test";
const EMAIL_REF = "JARVIS_EMAIL_TOKEN";
const identity: IdentityContext = {
  person_id: "person-eier", tenant_id: TENANT, memory_space_id: "business", session_id: "sess-secfix1-ingress", device_id: "dev-secfix1", channel: "api", auth_strength: "active"
};
const secrets = { name: "t", get: async (ref: string): Promise<string | null> => (ref === EMAIL_REF ? "fake-token-for-test" : null) };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix1-ingress-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_secfix1_ingress LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_secfix1_ingress");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Secfix1 ingress','business');
    INSERT INTO people (person_id, display_name) VALUES ('person-eier','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-eier','${TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-secfix1-ingress','${TENANT}','business');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_secfix1_ingress", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Mail { id: string; thread: string; from: string; to: string; cc?: string; subject: string; sent?: string }

function mailbox(messages: Mail[]): { transport: ToolTransport; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    transport: {
      invoke: async (action: string, parameters: Record<string, JsonValue>) => {
        if (action === "send") { sent.push(parameters); return { external_id: `gmail-${sent.length}` }; }
        if (action === "list_messages") return { data: { messages } as unknown as JsonValue };
        return {};
      }
    }
  };
}

function build(email: ToolTransport) {
  const notifier: ClassDNotifier = { ready: () => true, notify: async () => undefined };
  const support = new SupportService(appPool);
  const business = new BusinessService(appPool);
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: "person-eier", owner_tenants: [TENANT] }
  });
  const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier } });
  const transport = new SupportTransport(support, business, gateway);
  for (const tool of firstWaveTools({ support: transport, email })) gateway.register(tool);
  const emailService = new SupportEmailService(gateway, business, support, ACCOUNT, [INBOX]);
  return { support, business, emailService };
}

const ticketFor = async (thread: string): Promise<{ ticket_id: string; contact_id: string | null; entity_resolution: string }> =>
  (await adminPool.query("SELECT ticket_id, contact_id, entity_resolution FROM support_tickets WHERE tenant_id = $1 AND source_thread_id = $2", [TENANT, thread])).rows[0] as { ticket_id: string; contact_id: string | null; entity_resolution: string };

describe("F5: støtte-inngangen kobler kontakt kun via avsenderen for innkommende e-post", () => {
  it("PROBE (review B, LOW-1): ukjent avsender med en kjent kunde i Cc setter IKKE ticket.contact_id, og kundens adresse er ikke «på saken»", async () => {
    const m = mailbox([{ id: "m-cc", thread: "th-cc", from: "angriper@fremmed.test", to: INBOX, cc: "kunde.cc@kunde.test", subject: "Hjelp" }]);
    const t = build(m.transport);
    await t.business.createContact(TENANT, "business", { name: "Kunde Cc", email: "kunde.cc@kunde.test" });
    const stats = await t.emailService.ingestFromGmail(TENANT, "business", identity);
    expect(stats).toMatchObject({ ingested: 1, unmatched: 1 });
    const ticket = await ticketFor("th-cc");
    expect(ticket.contact_id).toBeNull();
    expect(ticket.entity_resolution).toBe("unmatched");
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, { to: "kunde.cc@kunde.test", subject: "Re", body: "x", idempotency_key: "k-cc" })).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("kjent avsender (From) kobler kontakten som før, uavhengig av hvem som står i Cc", async () => {
    const m = mailbox([{ id: "m-from", thread: "th-from", from: "Kari <kunde.from@kunde.test>", to: INBOX, cc: "annen@fremmed.test", subject: "Spørsmål" }]);
    const t = build(m.transport);
    const contact = await t.business.createContact(TENANT, "business", { name: "Kunde From", email: "kunde.from@kunde.test" });
    await t.emailService.ingestFromGmail(TENANT, "business", identity);
    const ticket = await ticketFor("th-from");
    expect(ticket.contact_id).toBe(contact.contact_id);
    expect(ticket.entity_resolution).toBe("matched");
  }, 60_000);

  it("From = kontoens adresse UTEN SENT-signalet gir ingen kontakt, ingen motpart og ingen svarmulighet", async () => {
    const m = mailbox([{ id: "m-spoof", thread: "th-spoof", from: ACCOUNT, to: INBOX, cc: "kunde.spoof@kunde.test", subject: "Falsk" }]);
    const t = build(m.transport);
    await t.business.createContact(TENANT, "business", { name: "Kunde Spoof", email: "kunde.spoof@kunde.test" });
    await t.emailService.ingestFromGmail(TENANT, "business", identity);
    const ticket = await ticketFor("th-spoof");
    expect(ticket.contact_id).toBeNull();
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, { to: ACCOUNT, subject: "Re", body: "x", idempotency_key: "k-spoof" })).rejects.toThrow("support_reply_recipient_not_on_ticket");
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, { to: "kunde.spoof@kunde.test", subject: "Re", body: "x", idempotency_key: "k-spoof2" })).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("utgående melding fra et alias (From er ikke kontoens adresse, men SENT-signal) registrerer ingen motpart og gir ingen svarmulighet til aliaset", async () => {
    const alias = "alias-ingress@example.test";
    const m = mailbox([{ id: "m-alias", thread: "th-alias", from: alias, to: "kunde.alias@kunde.test", cc: INBOX, subject: "Fra alias", sent: "true" }]);
    const t = build(m.transport);
    await t.business.createContact(TENANT, "business", { name: "Kunde Alias", email: "kunde.alias@kunde.test" });
    await t.emailService.ingestFromGmail(TENANT, "business", identity);
    const ticket = await ticketFor("th-alias");
    const events = await adminPool.query("SELECT event_type, metadata FROM support_ticket_events WHERE ticket_id = $1", [ticket.ticket_id]);
    expect(events.rows.some((r) => (r as { event_type: string }).event_type === "customer_message")).toBe(false);
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, { to: alias, subject: "Re", body: "x", idempotency_key: "k-alias" })).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("utgående (SENT-signal) til kunden med support-innboksen i Cc kobler kontakten via To", async () => {
    const m = mailbox([{ id: "m-out", thread: "th-out", from: ACCOUNT, to: "kunde.ut@kunde.test", cc: INBOX, subject: "Vi svarer", sent: "true" }]);
    const t = build(m.transport);
    const contact = await t.business.createContact(TENANT, "business", { name: "Kunde Ut", email: "kunde.ut@kunde.test" });
    await t.emailService.ingestFromGmail(TENANT, "business", identity);
    const ticket = await ticketFor("th-out");
    expect(ticket.contact_id).toBe(contact.contact_id);
  }, 60_000);
});
