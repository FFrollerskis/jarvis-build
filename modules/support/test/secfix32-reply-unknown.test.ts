import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type ClassDNotifier, type ToolTransport } from "@jarvis/tool-gateway";
import { BusinessService } from "@jarvis/business";
import { SupportService } from "../src/service.ts";
import { SupportTransport } from "../src/transport.ts";

/**
 * WP-SECFIX32: et brudd etter at e-posten er sendt (eller mens den sendes) er et UKJENT utfall. Sakens notat skal si det, aldri «feilet», og et gjentak sender ikke en gang til.
 * Et sikkert avslag (tilkobling nektet) beholder teksten «feilet».
 */
const TENANT = "tenant-support-s32";
const EMAIL_REF = "JARVIS_EMAIL_TOKEN";
const identity: IdentityContext = {
  person_id: "person-s32", tenant_id: TENANT, memory_space_id: "business", session_id: "sess-support-s32", device_id: "dev-support-s32", channel: "api", auth_strength: "active"
};
const secrets = { name: "t", get: async (ref: string): Promise<string | null> => (ref === EMAIL_REF ? "fake-token-for-test" : null) };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-support-s32-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_support_s32_test LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_support_s32_test");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Support S32','business');
    INSERT INTO people (person_id, display_name) VALUES ('person-s32','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-s32','${TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-support-s32-business','${TENANT}','business');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_support_s32_test", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

function build(fail: () => unknown): { gateway: ToolGateway; support: SupportService; sends: () => number } {
  let sends = 0;
  const email: ToolTransport = { invoke: async (action: string) => { if (action !== "send") return {}; sends += 1; throw fail(); } };
  const notifier: ClassDNotifier = { ready: () => true, notify: async () => undefined };
  const support = new SupportService(appPool);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: identity.person_id, owner_tenants: [TENANT] } });
  const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier } });
  for (const tool of firstWaveTools({ support: new SupportTransport(support, new BusinessService(appPool), gateway), email })) gateway.register(tool);
  return { gateway, support, sends: () => sends };
}

let threadSeq = 0;
async function newTicket(support: SupportService): Promise<string> {
  threadSeq += 1;
  const result = await support.ingestMessage(TENANT, "business", {
    channel: "email", source_type: "gmail", source_instance_id: "acct-s32", source_thread_id: `thread-s32-${threadSeq}`, source_message_id: `msg-s32-${threadSeq}`,
    subject: `S32 sak ${threadSeq}`, summary: "Kunde skriver", is_from_customer: true, entity_resolution: "unmatched", counterpart_email: "kunde@example.test"
  });
  return result.ticket.ticket_id;
}

const reply = (gateway: ToolGateway, ticketId: string, key: string) => gateway.execute({
  identity, tool_id: "support", action: "reply",
  parameters: { tenant_id: TENANT, memory_space: "business", ticket_id: ticketId, to: "kunde@example.test", subject: "Re: S32", body: "Svar", idempotency_key: key }
});

const notes = async (support: SupportService, ticketId: string): Promise<string[]> =>
  (await support.listEvents(TENANT, "business", ticketId)).filter((e) => e.event_type === "internal_note").map((e) => e.summary ?? "");

describe("svar der utsendelsen ikke ble bekreftet", () => {
  it("brudd etter sending: notatet sier at utfallet er ukjent (aldri «feilet»), svaret er ukjent og ikke avslått, og et gjentak sender ikke på nytt", async () => {
    const t = build(() => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    const ticketId = await newTicket(t.support);
    const first = await reply(t.gateway, ticketId, "s32-reply-1");
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.reason).toContain("outcome_unknown");
    const [note] = await notes(t.support, ticketId);
    expect(note).toContain("Utfallet av svaret er ukjent (kan være sendt)");
    expect(note).not.toContain("feilet");
    const second = await reply(t.gateway, ticketId, "s32-reply-1");
    expect(second.ok).toBe(false);
    expect(t.sends()).toBe(1);
  });

  it("tilkobling nektet (ingenting er sendt): notatet sier at forsøket feilet, og samme svar kan sendes igjen", async () => {
    const t = build(() => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }));
    const ticketId = await newTicket(t.support);
    const first = await reply(t.gateway, ticketId, "s32-reply-2");
    expect(first.ok).toBe(false);
    const [note] = await notes(t.support, ticketId);
    expect(note).toContain("Svar-forsoek feilet");
    expect(note).not.toContain("ukjent (kan");
    await reply(t.gateway, ticketId, "s32-reply-2");
    expect(t.sends()).toBe(2);
  });
});
