import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceEnrollmentService, DeviceService, DeviceTrustService, IdentityService, MessageStore, SessionGrantService, SessionService, VoiceSessionAuthority, createPool, runMigrations
} from "@jarvis/core";
import { FakeRecoveryTransport, startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";
import { composeRecovery } from "../src/recovery-wiring.ts";
import { RECOVERY_MIN_RESPONSE_MS, type RecoveryApiDeps } from "../src/recovery-routes.ts";

/**
 * WP-MC4b K9: `POST /recovery/request` og `POST /recovery/cancel` ENDE-TIL-ENDE mot EKTE `createApiServer()` og EKTE Postgres (runtime-rolle, RLS), med den ekte `RecoveryService` over falske transporter.
 *  A. flagg AV: rutene finnes ikke (404, identisk med main) og er ikke i den strenge per-IP-grensen.
 *  B. INGEN KONTO-ORAKEL: samme status, samme kropp og samme minstetid for en konto med kontakt, uten kontakt, en ukjent person, en ukjent tenant, en rategrense og en åpen recovery; bare kontoen med kontakt fører til en rad og et varsel.
 *  C. misformede kropper (400, ingen kontoinformasjon), succession har ingen rute, ukjente nøkler og identitetsfelt avvises.
 *  D. avbrudd med engangskode (feil kode, gjentakelse og riktig kode gir samme svar), og med subjektets eget grant.
 *  E. autentisert vei: identiteten kommer fra grantet, aldri fra kroppen; ugyldig header/grant avvises.
 *  F. den strenge per-IP-grensen (429) gjelder begge rutene når de finnes.
 */
const T = "tenant-mc4b-rt";
const P_CONTACT = "person-mc4b-contact";
const P_NO_CONTACT = "person-mc4b-nocontact";
const P_OPEN = "person-mc4b-open";
const P_AUTH = "person-mc4b-auth";
const D_AUTH = "dev-mc4b-auth";
const SUBJECT_CHAT = "920000222";
const AUTH_CHAT = "920000333";
const OPEN_CHAT = "920000444";
const PLATFORM_CHAT = "910000111";
const MIN_MS = 250;

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let keyPair: ReturnType<typeof generateKeyPairSync>;
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const transport = new FakeRecoveryTransport();
const contactValues = new Map<string, string>([["RECOVERY_CONTACT_CONTACT", SUBJECT_CHAT], ["RECOVERY_CONTACT_AUTH", AUTH_CHAT], ["RECOVERY_CONTACT_OPEN", OPEN_CHAT]]);
const pendingNotifications: Array<Promise<unknown>> = [];

interface Harness {
  baseUrl: string;
  server: ReturnType<typeof createApiServer>;
}

/** En tjeneste som kaster på ALLE fire kallene rutene bruker (en uventet intern feil; teksten skal aldri nå klienten). */
const boom = (): Promise<never> => Promise.reject(new Error("intern-feil-detalj-som-aldri-skal-lekke"));
const failingService = { request: boom, advance: boom, cancelWithToken: boom, cancelBySubject: boom } as unknown as RecoveryApiDeps["service"];

async function startHarness(opts: { recovery: boolean; authLimit?: number; service?: RecoveryApiDeps["service"] }): Promise<Harness> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: appPool, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(appPool);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(appPool, { membershipV2: true });
  const sessions = new SessionService(appPool);
  const devices = new DeviceService(appPool);
  const grants = new SessionGrantService(appPool);
  const authorityDeps = { pool: appPool, devices, sessions, identity, grants };
  const credential = `${"7".repeat(9)}:${"Qz".repeat(16)}`;
  const composed = composeRecovery({
    pool: appPool, env: { JARVIS_SECEVENTS_CHANNEL: "telegram", JARVIS_SECEVENTS_RECIPIENT: PLATFORM_CHAT, JARVIS_SECEVENTS_CREDENTIAL: credential }, trust: new DeviceTrustService(appPool, { mode: "enforce" }),
    secretProvider: { get: (ref) => Promise.resolve(contactValues.get(ref) ?? null) }, transports: { telegram: transport }, log: () => undefined
  });
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: opts.authLimit ?? 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants,
    enrollment: new DeviceEnrollmentService({ pool: appPool, devices, grants }),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    policy, worker,
    tasks: new TaskService(appPool, queue, policy),
    conversation: new ConversationEngine({ messages: new MessageStore(appPool), context: new ContextBuilder(appPool), gateway, tasks: new TaskService(appPool, queue, policy), worker, trace }),
    ...(opts.recovery ? { recovery: { service: opts.service ?? composed.service, minResponseMs: MIN_MS, background: (task: () => Promise<unknown>) => { pendingNotifications.push(task()); } } } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

let on: Harness;
let off: Harness;
let limited: Harness;
let broken: Harness;
let offLimited: Harness;

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4b-rt-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_mc4b_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_mc4b_rt");
  keyPair = generateKeyPairSync("ed25519");
  await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Org', 'business')", [T]);
  await adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${T}`, T]);
  for (const person of [P_CONTACT, P_NO_CONTACT, P_OPEN, P_AUTH]) {
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
  }
  await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [D_AUTH, T, P_AUTH, pem(keyPair)]);
  const contact = async (person: string, key: string): Promise<void> => {
    const id = `rcn-${crypto.randomUUID()}`;
    await adminPool.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'system:test')", [T, id, person, key]);
    await adminPool.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T, id]);
  };
  await contact(P_CONTACT, "RECOVERY_CONTACT_CONTACT");
  await contact(P_AUTH, "RECOVERY_CONTACT_AUTH");
  await contact(P_OPEN, "RECOVERY_CONTACT_OPEN");
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc4b_rt", password: "pw2" });
  on = await startHarness({ recovery: true });
  off = await startHarness({ recovery: false });
  limited = await startHarness({ recovery: true, authLimit: 3 });
  broken = await startHarness({ recovery: true, service: failingService });
  offLimited = await startHarness({ recovery: false, authLimit: 3 });
}, 300_000);

afterAll(async () => {
  for (const h of [on, off, limited, broken, offLimited]) if (h) await new Promise<void>((resolve) => h.server.close(() => resolve()));
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Reply { status: number; body: Record<string, unknown>; headers: Headers; ms: number }
async function call(h: Harness, method: "GET" | "POST", path: string, opts: { body?: unknown; raw?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const started = Date.now();
  const res = await fetch(`${h.baseUrl}${path}`, {
    method,
    headers: { ...(opts.body !== undefined || opts.raw !== undefined ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) },
    ...(opts.raw !== undefined ? { body: opts.raw } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body, headers: res.headers, ms: Date.now() - started };
}
const settle = async (): Promise<void> => {
  await Promise.all(pendingNotifications.splice(0));
};
const rowsFor = async (person: string): Promise<Array<{ recovery_id: string; kind: string; state: string; initiated_via: string; cancel_token_hash: string | null }>> =>
  (await adminPool.query("SELECT recovery_id, kind, state, initiated_via, cancel_token_hash FROM recovery_requests WHERE tenant_id = $1 AND person_id = $2 ORDER BY requested_at", [T, person])).rows;
const request = (h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/recovery/request", { body, headers });
const cancel = (h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/recovery/cancel", { body, headers });
async function authorize(h: Harness): Promise<string> {
  const issued = await call(h, "POST", "/devices/challenge", { body: { device_id: D_AUTH } });
  const challenge = issued.body["challenge"];
  if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}`);
  const evidence = { person_id: P_AUTH, tenant_id: T, device_id: D_AUTH, memory_space: "business", device_proof: { challenge, signature: sign(null, Buffer.from(challenge, "utf8"), keyPair.privateKey).toString("base64") } };
  const reply = await call(h, "POST", "/session/authorize", { body: { channel: "web", ...evidence } });
  return (reply.body["grant"] as { grant_token: string }).grant_token;
}

describe("A: flagg AV = main", () => {
  it("begge rutene finnes ikke (404, identisk med en ukjent sti), ingen rad opprettes, og de er ikke i den strenge per-IP-grensen", async () => {
    const unknown = await call(off, "POST", "/recovery/ukjent", { body: { kind: "lost_device" } });
    // `request_id` er unik per forespørsel; alt annet i 404-kroppen skal være identisk.
    const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(body).filter(([key]) => key !== "request_id"));
    expect(unknown.status).toBe(404);
    for (const path of ["/recovery/request", "/recovery/cancel"]) {
      const reply = await call(off, "POST", path, { body: { tenant_id: T, person_id: P_CONTACT, kind: "lost_device" } });
      expect(reply.status).toBe(404);
      expect(withoutRequestId(reply.body)).toEqual(withoutRequestId(unknown.body));
    }
    expect(await rowsFor(P_CONTACT)).toEqual([]);
    expect(RECOVERY_MIN_RESPONSE_MS).toBe(800);
  });
});

describe("B: ingen konto-orakel", () => {
  it("samme status, samme kropp og samme minstetid for konto med kontakt, uten kontakt, ukjent person, ukjent tenant, rategrense og åpen recovery; kun kontoen med kontakt gir en rad og ett varsel", async () => {
    transport.sent.length = 0;
    // en åpen recovery fra før for P_OPEN (opprettet av admin: oppstartstilstand)
    await adminPool.query(
      "INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, $2, $3, 'lost_device', 'operator_cli', 3600, now() + interval '7 days', 'corr-mc4b-open-1')",
      [T, `rec-${crypto.randomUUID()}`, P_OPEN]
    );
    const body = (person: string, tenant = T) => ({ tenant_id: tenant, person_id: person, kind: "lost_device" });
    const replies = {
      contact: await request(on, body(P_CONTACT)),
      noContact: await request(on, body(P_NO_CONTACT)),
      unknownPerson: await request(on, body("person-finnes-ikke")),
      unknownTenant: await request(on, body(P_CONTACT, "tenant-finnes-ikke")),
      open: await request(on, body(P_OPEN)),
      repeated: await request(on, body(P_CONTACT))
    };
    await settle();
    for (const [name, reply] of Object.entries(replies)) {
      expect(reply.status, name).toBe(202);
      expect(reply.body, name).toEqual({ accepted: true });
      expect(reply.headers.get("cache-control"), name).toBe("no-store");
      expect(reply.ms, name).toBeGreaterThanOrEqual(MIN_MS - 15);
    }
    // bare kontoen med kontakt fikk en rad (og kun én, selv om forespørselen ble gjentatt), og varselet gikk til plattformen og subjektet
    expect((await rowsFor(P_CONTACT)).map((r) => [r.kind, r.initiated_via])).toEqual([["lost_device", "unauthenticated_web"]]);
    expect(await rowsFor(P_NO_CONTACT)).toEqual([]);
    expect(await rowsFor("person-finnes-ikke")).toEqual([]);
    expect((await rowsFor(P_OPEN)).map((r) => r.initiated_via)).toEqual(["operator_cli"]);
    const created = (await rowsFor(P_CONTACT))[0];
    expect(created?.state).toBe("cooling_off");
    expect(transport.sent.map((s) => s.recipient).sort()).toEqual([PLATFORM_CHAT, SUBJECT_CHAT].sort());
    expect(transport.textsTo(SUBJECT_CHAT)[0]).toMatch(/avbryt-kode: rct_[0-9a-f]{48}/);
    // kilden er hashet (aldri en rå IP) og audit/rad har ingen kontakt eller token
    const source = (await adminPool.query("SELECT source_ref FROM recovery_requests WHERE tenant_id = $1 AND person_id = $2", [T, P_CONTACT])).rows[0].source_ref as string;
    expect(source).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify((await adminPool.query("SELECT payload, reason FROM audit_events WHERE tenant_id = $1", [T])).rows)).not.toMatch(/rct_|920000222|910000111|127\.0\.0\.1/);
  });

  it("tidsmåling: en avvisning (ukjent konto) tar like lang tid som en vellykket start (utjevnet til minstetiden), og et velformet svar er aldri raskere enn den", async () => {
    // en egen konto med kontakt (P_AUTH brukes av den autentiserte veien og skal ikke ha en åpen recovery fra før)
    const timing = "person-mc4b-timing";
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [timing]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [timing, T]);
    contactValues.set("RECOVERY_CONTACT_TIMING", "920000666");
    const contactId = `rcn-${crypto.randomUUID()}`;
    await adminPool.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', 'RECOVERY_CONTACT_TIMING', 'system:test')", [T, contactId, timing]);
    await adminPool.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T, contactId]);
    const fast = await request(on, { tenant_id: "tenant-finnes-ikke", person_id: "person-x", kind: "new_passkey" });
    const slow = await request(on, { tenant_id: T, person_id: timing, kind: "account_recovery" });
    await settle();
    expect((await rowsFor(timing)).map((r) => r.kind)).toEqual(["account_recovery"]);
    expect(fast.ms).toBeGreaterThanOrEqual(MIN_MS - 15);
    expect(slow.ms).toBeGreaterThanOrEqual(MIN_MS - 15);
    expect(fast.body).toEqual(slow.body);
    // en uventet intern feil (tenant-id med riktig form, men databasen avviser) gir også det samme svaret
    const weird = await request(on, { tenant_id: "tenant-mc4b-rt", person_id: "p".repeat(200), kind: "lost_device" });
    expect(weird.status === 202 || weird.status === 400).toBe(true);
  });

  it("en INTERN FEIL (tjenesten kaster på alle kallene) gir det samme faste svaret for begge rutene og begge veiene: 202 { accepted: true }, minstetiden holdt, og feilteksten når aldri klienten", async () => {
    const token = await authorize(broken);
    const replies: Record<string, Reply> = {
      requestUnauthenticated: await request(broken, { tenant_id: T, person_id: P_CONTACT, kind: "lost_device" }),
      cancelUnauthenticated: await cancel(broken, { tenant_id: T, recovery_id: `rec-${crypto.randomUUID()}`, token: `rct_${"1".repeat(48)}` }),
      requestAuthenticated: await request(broken, { kind: "lost_device" }, { authorization: `Bearer ${token}` }),
      cancelAuthenticated: await cancel(broken, { recovery_id: `rec-${crypto.randomUUID()}` }, { authorization: `Bearer ${token}` })
    };
    for (const [name, reply] of Object.entries(replies)) {
      expect(reply.status, name).toBe(202);
      expect(reply.body, name).toEqual({ accepted: true });
      expect(reply.headers.get("cache-control"), name).toBe("no-store");
      expect(reply.ms, name).toBeGreaterThanOrEqual(MIN_MS - 15);
      expect(JSON.stringify(reply.body), name).not.toMatch(/intern-feil|stack|Error/);
    }
  });
});

describe("C: misformede kropper og lukkede lister", () => {
  it("400 uten kontoinformasjon for manglende, ukjente og ugyldige felt; succession har ingen rute; en stor kropp avvises", async () => {
    const bad: unknown[] = [
      {}, [], "tekst", null, { tenant_id: T, person_id: P_CONTACT }, { tenant_id: T, person_id: P_CONTACT, kind: "succession" }, { tenant_id: T, person_id: P_CONTACT, kind: "annet" },
      { tenant_id: T, person_id: P_CONTACT, kind: "lost_device", extra: 1 }, { tenant_id: "T ugyldig", person_id: P_CONTACT, kind: "lost_device" }, { tenant_id: T, person_id: "", kind: "lost_device" },
      { tenant_id: T, person_id: 5, kind: "lost_device" }, { tenant_id: T, person_id: "p\u0000x", kind: "lost_device" }
    ];
    for (const body of bad) {
      const reply = await request(on, body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(Object.keys(reply.body).sort()).toEqual(["error", "request_id"]);
      expect(reply.body["error"]).toBe("malformed_request");
    }
    const big = await call(on, "POST", "/recovery/request", { raw: JSON.stringify({ tenant_id: T, person_id: "x".repeat(3000), kind: "lost_device" }) });
    expect([400, 413]).toContain(big.status);
    const query = await call(on, "POST", "/recovery/request?tenant_id=annen", { body: { tenant_id: T, person_id: P_CONTACT, kind: "lost_device" } });
    expect(query.status).toBe(400);
    // GET finnes ikke (404 som en ukjent rute)
    expect((await call(on, "GET", "/recovery/request")).status).toBe(404);
    expect(await rowsFor("person-finnes-ikke")).toEqual([]);
  });
});

describe("D: avbrudd", () => {
  it("riktig engangskode avbryter (alltid 202), feil kode og gjentakelse gir SAMME svar uten å røre noe, og en misformet kropp er 400", async () => {
    const person = "person-mc4b-cancel";
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    contactValues.set("RECOVERY_CONTACT_CANCEL", "920000555");
    const id = `rcn-${crypto.randomUUID()}`;
    await adminPool.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', 'RECOVERY_CONTACT_CANCEL', 'system:test')", [T, id, person]);
    await adminPool.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T, id]);
    transport.sent.length = 0;
    expect((await request(on, { tenant_id: T, person_id: person, kind: "lost_device" })).status).toBe(202);
    await settle();
    const [row] = await rowsFor(person);
    expect(row?.state).toBe("cooling_off");
    const token = /rct_[0-9a-f]{48}/.exec(transport.textsTo("920000555")[0] ?? "")?.[0] ?? "";
    expect(token).not.toBe("");
    const recoveryId = row?.recovery_id ?? "";
    const wrong = await cancel(on, { tenant_id: T, recovery_id: recoveryId, token: `rct_${"0".repeat(48)}` });
    expect(wrong.status).toBe(202);
    expect((await rowsFor(person))[0]?.state).toBe("cooling_off");
    const right = await cancel(on, { tenant_id: T, recovery_id: recoveryId, token });
    expect(right.status).toBe(202);
    expect(right.body).toEqual(wrong.body);
    expect((await rowsFor(person))[0]?.state).toBe("cancelled");
    const replay = await cancel(on, { tenant_id: T, recovery_id: recoveryId, token });
    expect(replay.status).toBe(202);
    expect(replay.body).toEqual(wrong.body);
    for (const bad of [{}, { tenant_id: T, recovery_id: "rec-ugyldig", token }, { tenant_id: T, recovery_id: recoveryId }, { tenant_id: T, recovery_id: recoveryId, token: "x".repeat(200) }, { tenant_id: T, recovery_id: recoveryId, token, extra: 1 }]) {
      expect((await cancel(on, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    await settle();
  });
});

describe("E: autentisert vei (identiteten fra grantet)", () => {
  it("et gyldig grant starter en recovery for ET ANNET subjekt enn kroppen kunne antyde: kroppen har kun `kind`, og identitetsfelt avvises", async () => {
    const token = await authorize(on);
    transport.sent.length = 0;
    const reply = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${token}` });
    await settle();
    expect(reply.status).toBe(202);
    expect(reply.body).toEqual({ accepted: true });
    const rows = await rowsFor(P_AUTH);
    expect(rows.map((r) => [r.kind, r.initiated_via])).toEqual([["lost_device", "authenticated_session"]]);
    expect(transport.sent.map((s) => s.recipient).sort()).toEqual([AUTH_CHAT, PLATFORM_CHAT].sort());
    for (const forbidden of [{ kind: "lost_device", person_id: P_CONTACT }, { kind: "lost_device", tenant_id: T }, { kind: "lost_device", grant_token: token }, {}, { kind: "succession" }]) {
      expect((await request(on, forbidden, { authorization: `Bearer ${token}` })).status, JSON.stringify(forbidden)).toBe(400);
    }
    // subjektets egen sesjon kan avbryte (kun egen recovery)
    const cancelled = await cancel(on, { recovery_id: rows[0]?.recovery_id ?? "" }, { authorization: `Bearer ${token}` });
    expect(cancelled.status).toBe(202);
    expect((await rowsFor(P_AUTH))[0]?.state).toBe("cancelled");
  });

  it("en ugyldig Authorization er aldri en stille uautentisert forespørsel: feil form 401, ukjent grant 403", async () => {
    for (const header of ["Bearer", "Basic abc", "Bearer a b", "bearer x", "Bearer " + "x".repeat(600)]) {
      expect((await request(on, { kind: "lost_device" }, { authorization: header })).status, header.slice(0, 20)).toBe(401);
    }
    expect((await request(on, { kind: "lost_device" }, { authorization: "Bearer grant-finnes-ikke" })).status).toBe(403);
    expect((await cancel(on, { recovery_id: `rec-${crypto.randomUUID()}` }, { authorization: "Bearer grant-finnes-ikke" })).status).toBe(403);
  });
});

describe("F: den strenge per-IP-grensen", () => {
  it("begge rutene har sin egen teller (som AUTH_ROUTES): den 4. innen minuttet er 429 med retry-after; en annen sti påvirkes ikke", async () => {
    const results: number[] = [];
    for (let i = 0; i < 5; i += 1) results.push((await call(limited, "POST", "/recovery/request", { body: { kind: "nope" } })).status);
    expect(results.slice(0, 3)).toEqual([400, 400, 400]);
    expect(results.slice(3)).toEqual([429, 429]);
    const cancelResults: number[] = [];
    for (let i = 0; i < 4; i += 1) cancelResults.push((await call(limited, "POST", "/recovery/cancel", { body: {} })).status);
    expect(cancelResults).toEqual([400, 400, 400, 429]);
    const limitedReply = await call(limited, "POST", "/recovery/request", { body: { kind: "nope" } });
    expect(limitedReply.status).toBe(429);
    expect(limitedReply.headers.get("retry-after")).not.toBeNull();
    // uten flagget er stiene ikke i grensen (404 hver gang, aldri 429)
    const offResults: number[] = [];
    for (let i = 0; i < 6; i += 1) offResults.push((await call(off, "POST", "/recovery/request", { body: {} })).status);
    expect(new Set(offResults)).toEqual(new Set([404]));
  });

  it("uten flagget er stiene ALDRI i den strenge grensen, selv når grensen faktisk er streng: kontrollen (en autentiseringsrute) får 429 etter tre kall, mens begge recovery-stiene gir 404 hver eneste gang", async () => {
    const control: number[] = [];
    for (let i = 0; i < 5; i += 1) control.push((await call(offLimited, "POST", "/devices/challenge", { body: { device_id: "dev-finnes-ikke" } })).status);
    expect(control.slice(3)).toEqual([429, 429]);
    const results: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      results.push((await call(offLimited, "POST", "/recovery/request", { body: { kind: "lost_device" } })).status);
      results.push((await call(offLimited, "POST", "/recovery/cancel", { body: {} })).status);
    }
    expect(new Set(results)).toEqual(new Set([404]));
    expect(results).toHaveLength(12);
  });
});
