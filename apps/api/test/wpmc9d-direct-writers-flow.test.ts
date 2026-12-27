import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ProductUsageService, USAGE_WEBHOOK_SIGNATURE_HEADER, signUsageWebhook } from "@jarvis/business";
import { CommsStore, CommsWebhookService, WEBHOOK_SECRET_REFS, parseCommsConfig } from "@jarvis/comms";
import { signDeviceProof, type IdentityContext } from "@jarvis/contracts";
import { ConversationGraphService } from "@jarvis/conversation-graph";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceEnrollmentService, DeviceService, IdentityService, MessageStore, ORG_DIRECT_WRITE_AUDIT_TYPE, OrgDirectWriteDeniedError, OrgLifecycleService,
  SessionGrantService, SessionService, VoiceSessionAuthority, createPool, runMigrations, setBusinessTenantCatalogFilter, setOrgDirectWritePort, type IdentityServiceOptions
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { CardService, FinanceService } from "@jarvis/finance";
import { LocalHashEmbedding, MemoryWriter, RuleBasedExtractor } from "@jarvis/memory";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { startMcMembershipV2 } from "../src/mc-membership.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-MC9 del d, F7 (d): signert webhook og chat/minne til en suspendert organisasjon, mot EKTE `createApiServer()`, ekte tjenester og ekte Postgres (runtime-rolle, RLS).
 *  A. flagg AV (porten aldri installert): en suspendert org behandles som før (uendret atferd).
 *  B. flagg PÅ (porten installert av `startMcMembershipV2`): aktiv behandles; suspendert gir 503 (webhooks) / 403 `org_write_denied` (chat) uten skriving, med én revisjonsrad i orgens tenant; feil signatur gir samme svar som
 *     uten porten og ingen revisjonsrad; reaktivert: den SAMME forespørselen (leverandørens nye forsøk) behandles.
 * Alt er syntetisk; verdier som ligner hemmeligheter bygges sammensatt.
 */
const T_ORG = "tenant-mc9d-org";
const T_OWN = "tenant-mc9d-own";
const PERSON = "person-mc9d";
const DEVICE = "dev-mc9d";
const STRIPE_SECRET = ["whsec", "mc9d", "fixture"].join("_");
const VIPPS_SECRET = ["vipps", "mc9d", "fixture"].join("-");
const NEO_KEY = ["neo", "mc9d", "key"].join("-");
const CARD_USER = "wallester-fixture";
const CARD_PASS = ["card", "mc9d", "fixture"].join("-");
const USAGE_SECRET = "u".repeat(48);
const META_SECRET = ["meta", "mc9d", "fixture"].join("-");
const PHONE_NUMBER_ID = "109876543210";
const owners = [T_OWN];

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const keyPair = generateKeyPairSync("ed25519");
const closers: Array<() => Promise<void>> = [];

interface Sent { path: string; body: string; headers: Record<string, string> }
interface Reply { status: number; text: string; body: Record<string, unknown> }
interface Case { name: string; source: string; table: string; make: () => Sent; badHeaders: (sent: Sent) => Record<string, string> }

let seq = 0;
const unique = (): number => ++seq;
const nowSec = (): number => Math.floor(Date.now() / 1000);

const stripeSent = (): Sent => {
  const n = unique();
  const body = JSON.stringify({ id: `evt_mc9d${n}`, type: "payment_intent.succeeded", created: nowSec(), data: { object: { id: `pi_mc9d${n}`, object: "payment_intent", amount: 1000, currency: "nok", status: "succeeded" } } });
  const ts = nowSec();
  return { path: "/webhooks/stripe", body, headers: { "stripe-signature": `t=${ts},v1=${createHmac("sha256", STRIPE_SECRET).update(`${ts}.${body}`).digest("hex")}` } };
};
const vippsSent = (host: string) => (): Sent => {
  const n = unique();
  const body = JSON.stringify({ reference: `ref-mc9d-${n}`, name: "CAPTURED", amount: { value: 1000, currency: "NOK" }, timestamp: new Date().toISOString(), pspReference: `psp-${n}` });
  const date = new Date().toUTCString();
  const hash = createHash("sha256").update(body).digest("base64");
  const signature = createHmac("sha256", VIPPS_SECRET).update(`POST\n/webhooks/vipps\n${date};${host};${hash}`, "utf8").digest("base64");
  return { path: "/webhooks/vipps", body, headers: { "x-ms-date": date, "x-ms-content-sha256": hash, authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${signature}` } };
};
const neoSent = (): Sent => ({ path: "/webhooks/neonomics", body: JSON.stringify({ paymentId: `neo-mc9d-${unique()}`, status: "ACSC" }), headers: { "x-api-key": NEO_KEY } });
const basic = (password: string): string => `Basic ${Buffer.from(`${CARD_USER}:${password}`).toString("base64")}`;
const cardSent = (): Sent => ({ path: "/webhooks/wallester", body: JSON.stringify({ event: "notification", type: "mc9d.unknown", data: { id: `obj-mc9d-${unique()}`, status: "x" } }), headers: { authorization: basic(CARD_PASS) } });
const usageSent = (): Sent => {
  const n = unique();
  const body = JSON.stringify({ events: [{ event_id: `mc9d-usage-${n}`, account_ref: "acct-mc9d-0001", feature: "chat.send", quantity: 1, occurred_at: new Date(Date.now() - 86_400_000).toISOString() }] });
  return { path: "/webhooks/product-usage", body, headers: { [USAGE_WEBHOOK_SIGNATURE_HEADER]: signUsageWebhook(body, USAGE_SECRET, nowSec()) } };
};
/** En STOP fra en ukjent avsender via Meta: lagrer avmeldingen og hendelsen (rettighetsbærende, derfor tydelig å se om den behandles). */
const metaSent = (): Sent => {
  const n = unique();
  const from = `4790${String(700000 + n)}`;
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba-mc9d", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "4791000000", phone_number_id: PHONE_NUMBER_ID }, messages: [{ from, id: `wamid-mc9d-${n}`, timestamp: String(nowSec()), type: "text", text: { body: "STOP" } }] } }] }] });
  return { path: "/webhooks/comms/meta", body, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", META_SECRET).update(body).digest("hex")}` } };
};

/** Signaturen brytes uten å endre kroppen. */
const broken = (name: string, sent: Sent): Record<string, string> => {
  const headers = { ...sent.headers };
  if (name === "stripe") headers["stripe-signature"] = `t=${nowSec()},v1=${"0".repeat(64)}`;
  if (name === "vipps") headers["authorization"] = String(headers["authorization"]).replace(/Signature=.*$/, `Signature=${"A".repeat(43)}=`);
  if (name === "neonomics") headers["x-api-key"] = `${NEO_KEY}x`;
  if (name === "wallester") headers["authorization"] = basic(`${CARD_PASS}x`);
  if (name === "product-usage") headers[USAGE_WEBHOOK_SIGNATURE_HEADER] = `t=${nowSec()},v1=${"0".repeat(64)}`;
  if (name === "meta") headers["x-hub-signature-256"] = `sha256=${"0".repeat(64)}`;
  return headers;
};

interface Server { base: string; port: number; chatCalls: () => number }
async function startServer(identityOptions: IdentityServiceOptions): Promise<Server> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  let calls = 0;
  const gateway = new ModelGateway({ pool: app, trace, providers: [new ScriptedAdapter(() => { calls++; return "ok"; })] });
  const queue = new PgTaskQueue(app);
  const identity = new IdentityService(app, identityOptions);
  const sessions = new SessionService(app);
  const devices = new DeviceService(app);
  const grants = new SessionGrantService(app);
  const authorityDeps = { pool: app, devices, sessions, identity, grants };
  const comms = parseCommsConfig({ JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "whatsapp", JARVIS_COMMS_WEBHOOKS: "meta", JARVIS_COMMS_TENANT_ID: T_ORG });
  const commsService = new CommsWebhookService({ store: new CommsStore(app), graph: new ConversationGraphService(app), config: comms, secrets: { get: async (ref) => (ref === WEBHOOK_SECRET_REFS.meta ? META_SECRET : null) }, clock: () => new Date() });
  const finance = new FinanceService(app, undefined, undefined, undefined, () => STRIPE_SECRET, () => T_ORG, undefined, undefined, () => VIPPS_SECRET, () => T_ORG, undefined, undefined, () => NEO_KEY, () => T_ORG);
  const cards = new CardService(app, undefined, undefined, () => ({ username: CARD_USER, password: CARD_PASS }), () => T_ORG);
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants,
    enrollment: new DeviceEnrollmentService({ pool: app, devices, grants }),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    policy, worker: new InProcessWorker(queue),
    conversation: new ConversationEngine({ messages: new MessageStore(app), context: new ContextBuilder(app), gateway, tasks: new TaskService(app, queue, policy), worker: new InProcessWorker(queue), trace }),
    finance: { service: finance, cards },
    productUsage: { service: new ProductUsageService(app, { webhookSecretProvider: async () => USAGE_SECRET, tenantResolver: () => T_ORG }) },
    comms: { webhooks: { service: commsService, providers: new Set(["meta" as const]) } }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, port, chatCalls: () => calls };
}

async function send(server: Server, sent: Sent, headers: Record<string, string> = sent.headers, extra: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(`${server.base}${sent.path}`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...extra }, body: sent.body });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* ikke json */ }
  return { status: res.status, text, body };
}

/** Svaret uten `request_id` (unik per forespørsel). */
const stable = (reply: Reply): unknown => ({ status: reply.status, body: Object.fromEntries(Object.entries(reply.body).filter(([key]) => key !== "request_id")) });

const count = async (table: string): Promise<number> => ((await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [T_ORG])).rows[0] as { n: number }).n;
const denials = async (): Promise<Array<{ reason: string; source: string; person_id: string; decision: string; payload: unknown }>> =>
  (await admin.query("SELECT reason, payload->>'source' AS source, person_id, decision, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY at, audit_id", [T_ORG, ORG_DIRECT_WRITE_AUDIT_TYPE])).rows as never;

const facts = { owner_confirmed: true, connections_revoked: true, export_handled: true, retention_evaluated: true, legal_hold_clear: true };
async function move(to: "suspended" | "active"): Promise<void> {
  const result = await new OrgLifecycleService(admin).transition({ tenant_id: T_ORG, to, reason: "mc9d-test", actor_person_id: PERSON, facts });
  expect(result.ok, JSON.stringify(result)).toBe(true);
}

async function authorize(server: Server): Promise<string> {
  const post = async (path: string, value: unknown): Promise<Reply> => send(server, { path, body: JSON.stringify(value), headers: {} });
  const issued = await post("/devices/challenge", { device_id: DEVICE, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const reply = await post("/session/authorize", { channel: "web", person_id: PERSON, tenant_id: T_ORG, device_id: DEVICE, memory_space: "business", device_proof: { challenge, signature: signDeviceProof(keyPair.privateKey, { purpose: "session", challenge }) } });
  if (reply.status !== 200) throw new Error(`authorize_failed:${reply.status}:${reply.text}`);
  return (reply.body["grant"] as { grant_token: string }).grant_token;
}
const chat = (server: Server, token: string, message: string, stream = false): Promise<Reply> =>
  send(server, { path: "/chat", body: JSON.stringify({ grant_token: token, message }), headers: {} }, {}, stream ? { accept: "text/event-stream" } : {});

let cases: Case[] = [];
let off: Server;
let on: Server;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc9d-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc9d LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc9d");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc9d", password: "pw2" });
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Person')", [PERSON]);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Org', 'business'), ($2, 'Eier', 'business')", [T_ORG, T_OWN]);
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${T_ORG}`, T_ORG]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, 'active', NULL)", [PERSON, T_ORG]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [DEVICE, T_ORG, PERSON, keyPair.publicKey.export({ type: "spki", format: "pem" }).toString()]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-mc9d', $1, 'Org', 'owner_controlled')", [T_ORG]);
  await new CommsStore(app).authorizeAccount(T_ORG, "business", { channel: "whatsapp", account_ref: PHONE_NUMBER_ID, provider: "meta_whatsapp", source: "owner_route" }, { person_id: PERSON, session_id: "sess-mc9d" });
}, 300_000);

afterAll(async () => {
  setOrgDirectWritePort(undefined);
  setBusinessTenantCatalogFilter(undefined);
  for (const close of closers) await close();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const buildCases = (server: Server): Case[] => [
  { name: "stripe", source: "stripe_webhook", table: "stripe_webhook_events", make: stripeSent, badHeaders: (s) => broken("stripe", s) },
  { name: "vipps", source: "vipps_webhook", table: "vipps_webhook_events", make: vippsSent(new URL(server.base).host), badHeaders: (s) => broken("vipps", s) },
  { name: "neonomics", source: "neonomics_webhook", table: "neonomics_webhook_events", make: neoSent, badHeaders: (s) => broken("neonomics", s) },
  { name: "wallester", source: "wallester_webhook", table: "wallester_webhook_events", make: cardSent, badHeaders: (s) => broken("wallester", s) },
  { name: "product-usage", source: "product_usage_webhook", table: "product_usage_events", make: usageSent, badHeaders: (s) => broken("product-usage", s) },
  { name: "meta", source: "comms_webhook", table: "comms_inbound_events", make: metaSent, badHeaders: (s) => broken("meta", s) }
];

const badReplies = new Map<string, unknown>();

describe("A: flagg AV - porten er aldri installert", () => {
  beforeAll(async () => {
    // den EKTE oppstartsveien uten flagget installerer ingenting (ingen spørring, ingen logg)
    const lines: unknown[] = [];
    const rt = await startMcMembershipV2({ pool: app, ownerTenants: owners, env: {}, log: (entry) => lines.push(entry) });
    expect(rt.enabled).toBe(false);
    expect(lines).toEqual([]);
    off = await startServer({});
    cases = buildCases(off);
    await move("suspended");
  });
  afterAll(async () => { await move("active"); });

  it("en suspendert org behandler gyldige webhooks som før (ingen ny kontroll, ingen revisjonsrad)", async () => {
    for (const c of cases) {
      const before = await count(c.table);
      const reply = await send(off, c.make());
      expect(reply.status, `${c.name}: ${reply.text}`).toBeLessThan(300);
      expect(await count(c.table), c.name).toBe(before + 1);
    }
    expect(await denials()).toEqual([]);
  });

  it("chat til en suspendert org lagres som før", async () => {
    const token = await authorize(off);
    const before = await count("messages");
    const reply = await chat(off, token, "hei fra flagg av");
    expect(reply.status, reply.text).toBe(200);
    expect(await count("messages")).toBeGreaterThan(before);
  });

  it("feil signatur uten porten (referansesvaret som skal være uendret med porten på)", async () => {
    for (const c of cases) {
      const sent = c.make();
      const reply = await send(off, sent, c.badHeaders(sent));
      expect([400, 401], `${c.name}: ${reply.text}`).toContain(reply.status);
      badReplies.set(c.name, stable(reply));
    }
  });
});

describe("B: flagg PÅ - porten installert av startMcMembershipV2", () => {
  let logged: string[] = [];
  beforeAll(async () => {
    const lines: string[] = [];
    const rt = await startMcMembershipV2({ pool: app, ownerTenants: owners, env: { JARVIS_MC_MEMBERSHIP_V2: "true" }, log: (entry) => lines.push(JSON.stringify(entry)) });
    logged = lines;
    on = await startServer(rt.identity ?? {});
    cases = buildCases(on);
  });

  it("aktiv org: hver webhook behandles (én ny rad per levering) og ingen avslag revideres", async () => {
    expect(logged.join()).not.toContain("failed");
    for (const c of cases) {
      const before = await count(c.table);
      const reply = await send(on, c.make());
      expect(reply.status, `${c.name}: ${reply.text}`).toBeLessThan(300);
      expect(await count(c.table), c.name).toBe(before + 1);
    }
    expect(await denials()).toEqual([]);
  });

  it("suspendert org: 503 uten org-tilstand i svaret, ingen innholdsrader, ett avslag per levering i orgens tenant (kun kilde); avmeldingen (STOP) registreres likevel med en gang", async () => {
    await move("suspended");
    const held: Array<{ c: Case; sent: Sent; before: number }> = [];
    const optOuts = await count("comms_recipient_opt_outs");
    for (const c of cases) {
      const sent = c.make();
      const before = await count(c.table);
      const seen = (await denials()).length;
      const reply = await send(on, sent);
      expect(reply.status, `${c.name}: ${reply.text}`).toBe(503);
      expect(stable(reply), c.name).toEqual({ status: 503, body: { error: "temporarily_unavailable" } });
      expect(typeof reply.body["request_id"], c.name).toBe("string");
      // meta-leveringen ER en STOP: kun den beskyttende skrivingen (avmeldingen og hendelsen den beviser)
      expect(await count(c.table), c.name).toBe(c.name === "meta" ? before + 1 : before);
      const rows = await denials();
      expect(rows.length, c.name).toBe(seen + 1);
      expect(rows.at(-1), c.name).toEqual({ reason: "org_write_denied:suspended", source: c.source, person_id: "system", decision: "DENY", payload: { source: c.source } });
      held.push({ c, sent, before });
    }
    expect(await count("comms_recipient_opt_outs")).toBe(optOuts + 1);

    // reaktivering: leverandørens NYE forsøk (samme forespørsel) behandles; STOP-en er allerede kjent og dobles ikke
    await move("active");
    for (const { c, sent, before } of held) {
      const reply = await send(on, sent);
      expect(reply.status, `${c.name}: ${reply.text}`).toBeLessThan(300);
      expect(await count(c.table), c.name).toBe(before + 1);
    }
    expect(await count("comms_recipient_opt_outs")).toBe(optOuts + 1);
  });

  /** Meta-batch: én melding per [avsender, id, tekst]. */
  const metaBatch = (messages: ReadonlyArray<readonly [string, string, string]>): Sent => {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba-mc9d", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { display_phone_number: "4791000000", phone_number_id: PHONE_NUMBER_ID },
      messages: messages.map(([from, id, text]) => ({ from, id, timestamp: String(nowSec()), type: "text", text: { body: text } }))
    } }] }] });
    return { path: "/webhooks/comms/meta", body, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", META_SECRET).update(body).digest("hex")}` } };
  };
  const optRows = async (): Promise<Array<{ status: string; recipient_hash: string }>> =>
    (await admin.query("SELECT status, recipient_hash FROM comms_recipient_opt_outs WHERE tenant_id = $1 ORDER BY created_at, opt_out_id", [T_ORG])).rows;
  const storedContent = async (): Promise<number> =>
    ((await admin.query("SELECT count(*)::int AS n FROM comms_inbound_events WHERE tenant_id = $1 AND content_excerpt IS NOT NULL", [T_ORG])).rows[0] as { n: number }).n;
  const receipts = async (): Promise<number> => count("comms_inbound_receipts");

  it("suspendert org, en batch med STOP, en vanlig melding og START: kun STOP skrives (med mottaket til START bokført); ingen annen innholdsskriving", async () => {
    await move("suspended");
    try {
      const n = unique();
      const before = { events: await count("comms_inbound_events"), optOuts: (await optRows()).length, content: await storedContent(), receipts: await receipts() };
      const reply = await send(on, metaBatch([
        [`4791${n}0001`, `wamid-mc9d-batch-${n}-a`, "STOP"], [`4791${n}0002`, `wamid-mc9d-batch-${n}-b`, "mc9d vanlig melding"], [`4791${n}0003`, `wamid-mc9d-batch-${n}-c`, "START"]
      ]));
      expect(reply.status, reply.text).toBe(503);
      expect({ events: await count("comms_inbound_events"), optOuts: (await optRows()).length, content: await storedContent(), receipts: await receipts() })
        .toEqual({ events: before.events + 1, optOuts: before.optOuts + 1, content: before.content, receipts: before.receipts + 1 });
      // WhatsApp-nøkler lagres hashet; den eneste nye raden fra batchen er STOP-en (ingen tekst, ingen identitet), aldri meldingen eller START-en
      const keys = ["a", "b", "c"].map((x) => `wa:msg:sha256:${createHash("sha256").update(`wamid-mc9d-batch-${n}-${x}`).digest("hex")}`);
      expect((await admin.query("SELECT event_key, kind, content_excerpt, identity_id FROM comms_inbound_events WHERE tenant_id = $1 AND event_key = ANY($2)", [T_ORG, keys])).rows)
        .toEqual([{ event_key: keys[0], kind: "opt_out", content_excerpt: null, identity_id: null }]);
    } finally {
      await move("active");
    }
  });

  it("suspendert org, STOP fra en KJENT identitet: registreres uten identitetsoppslag (identity_id er NULL)", async () => {
    const n = unique();
    const from = `4794${n}0001`;
    const link = await new ConversationGraphService(app).linkChannelIdentity(T_ORG, "business", { channel: "whatsapp", channel_identifier: `+${from}`, confidence: 1, match_method: "exact_phone_e164", display_name: "Kunde" });
    const rowFor = async (id: string): Promise<unknown[]> =>
      (await admin.query("SELECT kind, identity_id FROM comms_inbound_events WHERE tenant_id = $1 AND event_key = $2", [T_ORG, `wa:msg:sha256:${createHash("sha256").update(id).digest("hex")}`])).rows;
    // kontroll: en aktiv org løser identiteten (ellers ville NULL under ikke bevise noe)
    expect((await send(on, metaBatch([[from, `wamid-mc9d-known-${n}-a`, "mc9d hei"]]))).status).toBeLessThan(300);
    expect(await rowFor(`wamid-mc9d-known-${n}-a`)).toEqual([{ kind: "message", identity_id: link.identity_id }]);
    await move("suspended");
    try {
      expect((await send(on, metaBatch([[from, `wamid-mc9d-known-${n}-b`, "STOP"]]))).status).toBe(503);
      expect(await rowFor(`wamid-mc9d-known-${n}-b`)).toEqual([{ kind: "opt_out", identity_id: null }]);
    } finally {
      await move("active");
    }
  });

  it("rekkefølgen holder: en START mottatt før en STOP (begge mens org-en var suspendert) opphever den ikke når START-en leveres på nytt", async () => {
    // tie-margin 0, så KUN mottaksrekkefølgen avgjør (ellers ville marginen skjule en tapt rekkefølge i en rask test)
    const service = new CommsWebhookService({
      store: new CommsStore(app, undefined, { startTieMarginMs: 0 }), graph: new ConversationGraphService(app),
      config: parseCommsConfig({ JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "whatsapp", JARVIS_COMMS_WEBHOOKS: "meta", JARVIS_COMMS_TENANT_ID: T_ORG }),
      secrets: { get: async (ref) => (ref === WEBHOOK_SECRET_REFS.meta ? META_SECRET : null) }, clock: () => new Date()
    });
    const handle = (sent: Sent): Promise<unknown> => service.handle("meta", { method: "POST", headers: sent.headers, rawBody: Buffer.from(sent.body), pathAndQuery: sent.path, query: new URLSearchParams() });
    const n = unique();
    const from = `4792${n}0001`;
    const start = metaBatch([[from, `wamid-mc9d-order-${n}-start`, "START"]]);
    const stopWord = metaBatch([[from, `wamid-mc9d-order-${n}-stop`, "STOP"]]);
    await move("suspended");
    const before = (await optRows()).length;
    try {
      await expect(handle(start)).rejects.toBeInstanceOf(OrgDirectWriteDeniedError);
      await expect(handle(stopWord)).rejects.toBeInstanceOf(OrgDirectWriteDeniedError);
      expect((await optRows()).length).toBe(before + 1);
    } finally {
      await move("active");
    }
    await expect(handle(start)).resolves.toMatchObject({ status: 200, body: { events: { opt_ins: 1 } } });
    expect((await optRows()).slice(before).map((r) => r.status)).toEqual(["active"]);
  });

  it("feiler den beskyttende skrivingen, svarer tjenesten fortsatt med avslaget (leverandøren prøver igjen), og feilen logges", async () => {
    const warned: Array<Record<string, unknown>> = [];
    const store = new CommsStore(app);
    store.recordInbound = async () => { throw new Error("syntetisk_skrivefeil"); };
    const service = new CommsWebhookService({
      store, graph: new ConversationGraphService(app),
      config: parseCommsConfig({ JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "whatsapp", JARVIS_COMMS_WEBHOOKS: "meta", JARVIS_COMMS_TENANT_ID: T_ORG }),
      secrets: { get: async (ref) => (ref === WEBHOOK_SECRET_REFS.meta ? META_SECRET : null) }, clock: () => new Date(), warn: (event) => warned.push(event)
    });
    const n = unique();
    const sent = metaBatch([[`4793${n}0001`, `wamid-mc9d-fail-${n}`, "STOP"]]);
    await move("suspended");
    try {
      await expect(service.handle("meta", { method: "POST", headers: sent.headers, rawBody: Buffer.from(sent.body), pathAndQuery: sent.path, query: new URLSearchParams() })).rejects.toBeInstanceOf(OrgDirectWriteDeniedError);
      expect(warned).toEqual([{ msg: "comms_stop_registration_failed", provider: "meta", error: "syntetisk_skrivefeil" }]);
    } finally {
      await move("active");
    }
  });

  it("feil signatur til en suspendert org: SAMME svar som uten porten (ingen org-tilstand lekkes) og ingen revisjonsrad", async () => {
    await move("suspended");
    try {
      const seen = (await denials()).length;
      for (const c of cases) {
        const sent = c.make();
        const before = await count(c.table);
        const reply = await send(on, sent, c.badHeaders(sent));
        expect(stable(reply), c.name).toEqual(badReplies.get(c.name));
        expect(await count(c.table), c.name).toBe(before);
      }
      expect((await denials()).length).toBe(seen);
    } finally {
      await move("active");
    }
  });

  it("chat: suspendert org får 403 org_write_denied uten lagring og uten modellkall; SSE får `error` med samme kode; økt og lesing er uendret", async () => {
    const token = await authorize(on);
    expect((await chat(on, token, "hei mens aktiv")).status).toBe(200);
    await move("suspended");
    try {
      const fresh = await authorize(on); // økt og lesing virker fortsatt
      const before = await count("messages");
      const modelCalls = on.chatCalls();
      const reply = await chat(on, fresh, "hei mens suspendert");
      expect(reply.status, reply.text).toBe(403);
      expect(stable(reply)).toEqual({ status: 403, body: { error: "org_write_denied", reason: "org_write_denied:suspended" } });
      const stream = await chat(on, fresh, "hei igjen", true);
      expect(stream.status).toBe(200);
      expect(stream.text).toContain("event: error");
      expect(stream.text).toContain("org_write_denied");
      expect(stream.text).not.toContain("Noe gikk galt");
      expect(await count("messages")).toBe(before);
      expect(on.chatCalls()).toBe(modelCalls);
      expect((await denials()).slice(-2).map((r) => r.source)).toEqual(["chat_message", "chat_message"]);
    } finally {
      await move("active");
    }
    expect((await chat(on, await authorize(on), "hei etter reaktivering")).status).toBe(200);
  });

  it("minne: ny tekst, forslag, anvendelse og godkjenning av karantene stenges; tilbaketrekking og avvisning virker fortsatt", async () => {
    const identity: IdentityContext = { person_id: PERSON, tenant_id: T_ORG, memory_space_id: "business", session_id: "sess-mc9d-mem", device_id: DEVICE, channel: "api", auth_strength: "active" };
    const writer = new MemoryWriter(app, new LocalHashEmbedding(), new RuleBasedExtractor(), new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }));
    const source = { kind: "conversation" as const, ref: "mc9d", trust: "trusted" as const };
    const added = await writer.apply(identity, source, { space: "business", type: "semantic", subject: "mc9d emne", content: "innhold før suspendering", confidence: 0.9 });
    const proposed = await writer.propose(identity, { subject: "mc9d forslag", content: "et forslag før suspendering" });
    await move("suspended");
    try {
      const items = await count("memory_items");
      const episodes = await count("memory_episodes");
      const writes: Array<() => Promise<unknown>> = [
        () => writer.ingestText(identity, source, "Jeg liker kaffe uten sukker om morgenen"),
        () => writer.apply(identity, source, { space: "business", type: "semantic", subject: "mc9d annet", content: "skal ikke lagres", confidence: 0.9 }),
        () => writer.propose(identity, { subject: "mc9d annet forslag", content: "skal heller ikke lagres" }),
        () => writer.promoteFromQuarantine(identity, "business", proposed.memory_item_id)
      ];
      for (const write of writes) await expect(write()).rejects.toBeInstanceOf(OrgDirectWriteDeniedError);
      expect(await count("memory_items")).toBe(items);
      expect(await count("memory_episodes")).toBe(episodes);
      await writer.invalidate(identity, "business", added.memory_item_id, "owner_request");
      await expect(writer.rejectFromQuarantine(identity, "business", proposed.memory_item_id)).resolves.toBe(true);
    } finally {
      await move("active");
    }
  });

  it("en database-feil i porten stenger skrivingen (fail closed) som midlertidig feil: webhook og chat gir 503, og kun STOP-en skrives", async () => {
    const pool = createPool({ host: "127.0.0.1", port: 1, database: "none", user: "none", password: "none" });
    const { createOrgWriteGate } = await import("@jarvis/core");
    const token = await authorize(on);
    setOrgDirectWritePort({ pool: app, gate: createOrgWriteGate(pool) });
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const c of cases) {
        const before = await count(c.table);
        const reply = await send(on, c.make());
        expect(reply.status, `${c.name}: ${reply.text}`).toBe(503);
        // meta-leveringen er en STOP: den beskyttende skrivingen skjer også når porten ikke kan lese
        expect(await count(c.table), c.name).toBe(c.name === "meta" ? before + 1 : before);
      }
      expect((await denials()).at(-1)?.reason).toBe("org_write_gate_unavailable");
      const messages = await count("messages");
      const reply = await chat(on, token, "hei mens porten ikke kan lese");
      expect(reply.status, reply.text).toBe(503);
      expect(stable(reply)).toEqual({ status: 503, body: { error: "temporarily_unavailable", reason: "org_write_gate_unavailable" } });
      const stream = await chat(on, token, "hei igjen", true);
      expect(stream.text).toContain("event: error");
      expect(stream.text).toContain("temporarily_unavailable");
      expect(stream.text).not.toContain("org_write_denied");
      expect(await count("messages")).toBe(messages);
    } finally {
      spy.mockRestore();
      await pool.end().catch(() => undefined);
    }
  });
});
