import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
 * WP-SECFIX1 (F1-3, L3 b): `SupportEmailService.reply` krever at `to` er en adresse som ALLEREDE står på saken: kontaktens e-post, eller en motpart (avsender) fra kildetråden som ble registrert da meldingen kom inn. Alt annet avvises med
 * koden `support_reply_recipient_not_on_ticket`, og det nøstede `email.send` (klasse D) kalles ALDRI. Gjelder alle kallere. Ekte ToolGateway med håndhevet klasse D, ekte Postgres; kun e-postleveransen er en teller.
 */
const TENANT = "tenant-secfix1-reply";
const ACCOUNT = "konto-secfix1@example.test";
const INBOX = "support-secfix1@example.test";
const CUSTOMER = "kunde@example.test";
const EMAIL_REF = "JARVIS_EMAIL_TOKEN";
const identity: IdentityContext = {
  person_id: "person-eier", tenant_id: TENANT, memory_space_id: "business", session_id: "sess-secfix1", device_id: "dev-secfix1", channel: "api", auth_strength: "active"
};
const secrets = { name: "t", get: async (ref: string): Promise<string | null> => (ref === EMAIL_REF ? "fake-token-for-test" : null) };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

// WP-SECFIX28 (D-534 d): ingen innebygd Google-konto; transportveien (`support.reply`) bygger tjenesten selv og leser kontoen fra miljøet.
beforeAll(() => vi.stubEnv("JARVIS_GOOGLE_ACCOUNT", ACCOUNT));
afterAll(() => vi.unstubAllEnvs());

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix1-reply-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_secfix1_reply LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_secfix1_reply");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Secfix1 reply','business');
    INSERT INTO people (person_id, display_name) VALUES ('person-eier','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-eier','${TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-secfix1-business','${TENANT}','business');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_secfix1_reply", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Mail { id: string; thread: string; from: string; to: string; cc?: string; subject: string }

/** E-posttransport som teller utsendelser og kan levere en innboks (list_messages) til ingress. */
function mailbox(messages: Mail[] = []): { transport: ToolTransport; sent: Array<Record<string, unknown>> } {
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
  return { gateway, support, business, emailService };
}

const input = (to: string, key: string) => ({ to, subject: "Re: sak", body: "Svar", idempotency_key: key });
let seq = 0;
const uniq = (prefix: string) => `${prefix}-${(seq += 1)}`;

async function ticketWithContact(t: ReturnType<typeof build>, email: string | null) {
  const contact = await t.business.createContact(TENANT, "business", { name: "Kunde", ...(email !== null ? { email } : {}) });
  return t.support.createTicket(TENANT, "business", { subject: uniq("Sak med kontakt"), contact_id: contact.contact_id });
}

describe("L3 b: mottakeren må allerede stå på saken", () => {
  it("PROBE F1-3(2): `to` som ikke finnes på saken avvises, og email.send kalles ALDRI", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await ticketWithContact(t, CUSTOMER);
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input("angriper@evil.example", uniq("k")))).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
    // ingen svar-hendelse registrert (verken agent_reply eller internal_note)
    const types = (await t.support.listEvents(TENANT, "business", ticket.ticket_id)).map((e) => e.event_type);
    expect(types).toEqual(["ticket_created"]);
  }, 60_000);

  it("kontaktens e-post (også med annen store/små bokstaver) er tillatt", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await ticketWithContact(t, "Kunde.Stor@Example.test");
    const res = await t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input("kunde.stor@example.test", uniq("k")));
    expect(res.sent).toBe(true);
    expect(m.sent).toHaveLength(1);
  }, 60_000);

  it("F15: mottakeren sammenlignes uten hensyn til store/små bokstaver fra begge sider, og den TRIMMEDE adressen er den som sendes", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await ticketWithContact(t, "kunde.liten@example.test");
    const res = await t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input("  Kunde.Liten@Example.TEST  ", uniq("k")));
    expect(res.sent).toBe(true);
    expect(m.sent).toEqual([expect.objectContaining({ to: "Kunde.Liten@Example.TEST" })]);
  }, 60_000);

  it("F15: en kontaktadresse lagret i uegnet form (flere adresser) gir ALDRI treff, selv om mottakeren er identisk med den", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const multi = `${CUSTOMER}, tredje@example.test`;
    const ticket = await ticketWithContact(t, multi);
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input(multi, uniq("k")))).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("motparten i kildetråden (avsenderen som ble registrert ved innlesing) er tillatt - også uten kontakt", async () => {
    const m = mailbox([{ id: "m-1", thread: "th-1", from: "Ukjent <ukjent@example.test>", to: INBOX, subject: "Hjelp" }]);
    const t = build(m.transport);
    const stats = await t.emailService.ingestFromGmail(TENANT, "business", identity);
    expect(stats.ingested).toBe(1);
    const ticket = (await adminPool.query("SELECT ticket_id FROM support_tickets WHERE tenant_id = $1 AND source_thread_id = 'th-1'", [TENANT])).rows[0] as { ticket_id: string };
    const res = await t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input("ukjent@example.test", uniq("k")));
    expect(res.sent).toBe(true);
    expect(m.sent).toEqual([expect.objectContaining({ to: "ukjent@example.test" })]);
  }, 60_000);

  it("en annen adresse i samme tråd (Cc/To fra innkommende e-post) er IKKE på saken: avvist", async () => {
    const m = mailbox([{ id: "m-2", thread: "th-2", from: "avsender@example.test", to: INBOX, cc: "tredjepart@example.test", subject: "Hjelp 2" }]);
    const t = build(m.transport);
    await t.emailService.ingestFromGmail(TENANT, "business", identity);
    const ticket = (await adminPool.query("SELECT ticket_id FROM support_tickets WHERE tenant_id = $1 AND source_thread_id = 'th-2'", [TENANT])).rows[0] as { ticket_id: string };
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input("tredjepart@example.test", uniq("k")))).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("manuell sak uten kontakt og uten kildetråd: ingen mottaker er tillatt (avvist)", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await t.support.createTicket(TENANT, "business", { subject: uniq("Manuell") });
    await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input(CUSTOMER, uniq("k")))).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("ugyldige former avvises: flere adresser, visningsnavn med feil adresse, tom, og adresse etter komma", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await ticketWithContact(t, CUSTOMER);
    for (const bad of [`${CUSTOMER}, angriper@evil.example`, `${CUSTOMER},angriper@evil.example`, "", "  ", "ikke-en-adresse", `Kunde <angriper@evil.example>`]) {
      await expect(t.emailService.reply(TENANT, "business", identity, ticket.ticket_id, input(bad, uniq("k"))), JSON.stringify(bad)).rejects.toThrow("support_reply_recipient_not_on_ticket");
    }
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("kun en innkommende kundemelding gir en tillatt motpart: en annen hendelsestype med samme metadata teller ikke", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await t.support.createTicket(TENANT, "business", { subject: uniq("Manuell uten kontakt") });
    const faked = Object.create(t.support) as SupportService;
    faked.listEvents = (async () => [{ event_type: "internal_note", metadata: { counterpart_email: CUSTOMER } }]) as never;
    const emailService = new SupportEmailService(t.gateway, t.business, faked, ACCOUNT, [INBOX]);
    await expect(emailService.reply(TENANT, "business", identity, ticket.ticket_id, input(CUSTOMER, uniq("k")))).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("fail-closed: en feil under oppslaget av hendelser gir avvisning, aldri tillatelse", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await t.support.createTicket(TENANT, "business", { subject: uniq("Manuell feil") });
    const faked = Object.create(t.support) as SupportService;
    faked.listEvents = (async () => { throw new Error("db nede"); }) as never;
    const emailService = new SupportEmailService(t.gateway, t.business, faked, ACCOUNT, [INBOX]);
    await expect(emailService.reply(TENANT, "business", identity, ticket.ticket_id, input(CUSTOMER, uniq("k")))).rejects.toThrow("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
  }, 60_000);

  it("gjennom verktøyet support.reply (som eier): fremmed mottaker gir feil, email.send kalles aldri; riktig mottaker sendes", async () => {
    const m = mailbox();
    const t = build(m.transport);
    const ticket = await ticketWithContact(t, CUSTOMER);
    const call = (to: string) => t.gateway.execute({
      identity, tool_id: "support", action: "reply",
      parameters: { tenant_id: TENANT, ticket_id: ticket.ticket_id, to, subject: "Re: sak", body: "Svar", idempotency_key: uniq("k") } as never
    });
    const bad = await call("angriper@evil.example");
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).toContain("support_reply_recipient_not_on_ticket");
    expect(m.sent).toEqual([]);
    const good = await call(CUSTOMER);
    expect(good.ok).toBe(true);
    expect(m.sent).toHaveLength(1);
  }, 60_000);
});
