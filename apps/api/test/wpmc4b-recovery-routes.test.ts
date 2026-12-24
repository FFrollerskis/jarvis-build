import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recoveryContactSecretKey, signDeviceProof } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceEnrollmentService, DeviceService, DeviceTrustService, IdentityService, MessageStore, SessionGrantService, SessionService, VoiceSessionAuthority, createPool, fingerprintPem, runMigrations, withTenantTransaction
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
 * WP-MC4b K9 (+ fiks-runde 1): `POST /recovery/request`, `/recovery/confirm`, `/recovery/cancel` og `/recovery/contact/cancel` ENDE-TIL-ENDE mot EKTE `createApiServer()` og EKTE Postgres (runtime-rolle, RLS), med den ekte `RecoveryService` over falske transporter.
 *  A. flagg AV: rutene finnes ikke (404, identisk med main) og er ikke i den strenge per-IP-grensen.
 *  B. INGEN KONTO-ORAKEL: samme status, samme kropp og samme minstetid for en konto med kontakt, uten kontakt, en ukjent person, en ukjent tenant, en rategrense og en åpen recovery; bare kontoen med kontakt fører til en rad og et varsel.
 *  C. misformede kropper (400, ingen kontoinformasjon), succession har ingen rute, ukjente nøkler og identitetsfelt avvises.
 *  D. bekreftelse og avbrudd med engangskode (feil kode, gjentakelse og riktig kode gir samme svar); en kode-rute bruker ALDRI Authorization; kontaktbyttets avbruddskode har sin egen rute.
 *  E. autentisert vei (kun `request`): identiteten kommer fra grantet, aldri fra kroppen; ugyldig header/grant avvises; det finnes INGEN autentisert avbruddsvei.
 *  F. den strenge per-IP-grensen (429) gjelder alle rutene når de finnes.
 *  G. (fiks-runde 2, A-M2; skjerpet av WP-SECFIX6, R11) minstekrav til en autentisert start: step-up (enhetssignert økt fra en eier-kanal) OG en `trusted` enhet, ellers `403 step_up_required` (samme svar for alle årsaker; reviewer A: N6 med snudd utfall).
 *  H. (fiks-runde 2, A-L1) varslene om en bekreftelse/avbrudd går i bakgrunnen: en treg transport (1,2 s per melding) gjør ikke svaret til en riktig kode målbart tregere enn svaret til en gal kode.
 * Hver forespørsel får en egen `X-Forwarded-For` (kun fra loopback; den siste verdien er nøkkelen) så kildekvoten (5 forsøk per time per kilde) ikke er en del av det som testes her; F bruker SAMME IP med vilje.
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
/** Kontaktnøkkelen er AVLEDET av (tenant, person): `RECOVERY_CONTACT_` + 16 store hex (databasen og leseren håndhever det). */
const keyOf = (person: string): string => recoveryContactSecretKey(T, person);
const contactValues = new Map<string, string>([[keyOf(P_CONTACT), SUBJECT_CHAT], [keyOf(P_AUTH), AUTH_CHAT], [keyOf(P_OPEN), OPEN_CHAT]]);
const pendingNotifications: Array<Promise<unknown>> = [];

interface Harness {
  baseUrl: string;
  server: ReturnType<typeof createApiServer>;
}

/** En tjeneste som kaster på ALLE kallene rutene bruker (en uventet intern feil; teksten skal aldri nå klienten). */
const boom = (): Promise<never> => Promise.reject(new Error("intern-feil-detalj-som-aldri-skal-lekke"));
const failingService = { request: boom, advance: boom, cancelWithToken: boom, confirmWithToken: boom, deviceTrusted: boom } as unknown as RecoveryApiDeps["service"];
const failingContacts = { cancelChange: boom } as unknown as NonNullable<RecoveryApiDeps["contacts"]>;

async function startHarness(opts: { recovery: boolean; authLimit?: number; service?: RecoveryApiDeps["service"]; contacts?: RecoveryApiDeps["contacts"]; noContacts?: boolean }): Promise<Harness> {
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
  const composed = compose();
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: opts.authLimit ?? 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants,
    enrollment: new DeviceEnrollmentService({ pool: appPool, devices, grants }),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    policy, worker,
    tasks: new TaskService(appPool, queue, policy),
    conversation: new ConversationEngine({ messages: new MessageStore(appPool), context: new ContextBuilder(appPool), gateway, tasks: new TaskService(appPool, queue, policy), worker, trace }),
    ...(opts.recovery ? { recovery: { service: opts.service ?? composed.service, ...(opts.noContacts === true ? {} : { contacts: opts.contacts ?? composed.contacts }), minResponseMs: MIN_MS, background: (task: () => Promise<unknown>) => { pendingNotifications.push(task()); } } } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

let on: Harness;
let off: Harness;
let limited: Harness;
let broken: Harness;
let offLimited: Harness;
let uncontacted: Harness;

/** Den ekte sammensetningen (SAMME kanal, kontaktkilde og transport som rutene bruker); en test kan lage sin egen instans mot samme database. */
const compose = (via: FakeRecoveryTransport = transport): ReturnType<typeof composeRecovery> => {
  const credential = `${"7".repeat(9)}:${"Qz".repeat(16)}`;
  return composeRecovery({
    pool: appPool, env: { JARVIS_SECEVENTS_CHANNEL: "telegram", JARVIS_SECEVENTS_RECIPIENT: PLATFORM_CHAT, JARVIS_SECEVENTS_CREDENTIAL: credential }, trust: new DeviceTrustService(appPool, { mode: "enforce" }),
    secretProvider: { get: (ref) => Promise.resolve(contactValues.get(ref) ?? null) }, transports: { telegram: via }, log: () => undefined
  });
};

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
  await contact(P_CONTACT, keyOf(P_CONTACT));
  await contact(P_AUTH, keyOf(P_AUTH));
  await contact(P_OPEN, keyOf(P_OPEN));
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc4b_rt", password: "pw2" });
  on = await startHarness({ recovery: true });
  off = await startHarness({ recovery: false });
  limited = await startHarness({ recovery: true, authLimit: 3 });
  broken = await startHarness({ recovery: true, service: failingService, contacts: failingContacts });
  offLimited = await startHarness({ recovery: false, authLimit: 3 });
  uncontacted = await startHarness({ recovery: true, authLimit: 3, noContacts: true });
}, 300_000);

afterAll(async () => {
  for (const h of [on, off, limited, broken, offLimited, uncontacted]) if (h) await new Promise<void>((resolve) => h.server.close(() => resolve()));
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
const rowsFor = async (person: string): Promise<Array<{ recovery_id: string; kind: string; state: string; initiated_via: string; cancel_token_hash: string | null; confirm_token_hash: string | null; contact_confirmed_at: Date | null }>> =>
  (await adminPool.query("SELECT recovery_id, kind, state, initiated_via, cancel_token_hash, confirm_token_hash, contact_confirmed_at FROM recovery_requests WHERE tenant_id = $1 AND person_id = $2 ORDER BY requested_at", [T, person])).rows;
/** Hver forespørsel kommer fra sin egen «IP» (loopback stoler på siste `X-Forwarded-For`), så kildekvoten er ikke en del av det som testes; en test kan overstyre headeren (F bruker SAMME IP med vilje). */
let ipCounter = 0;
const freshIp = (): Record<string, string> => ({ "x-forwarded-for": `198.51.100.${(ipCounter += 1) % 250}` });
const request = (h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/recovery/request", { body, headers: { ...freshIp(), ...headers } });
const confirm = (h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/recovery/confirm", { body, headers: { ...freshIp(), ...headers } });
const cancel = (h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/recovery/cancel", { body, headers: { ...freshIp(), ...headers } });
const contactCancel = (h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/recovery/contact/cancel", { body, headers: { ...freshIp(), ...headers } });
const ALL_PATHS = ["/recovery/request", "/recovery/confirm", "/recovery/cancel", "/recovery/contact/cancel"] as const;
async function authorize(h: Harness): Promise<string> {
  const issued = await call(h, "POST", "/devices/challenge", { body: { device_id: D_AUTH, purpose: "session" } });
  const challenge = issued.body["challenge"];
  if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}`);
  const evidence = { person_id: P_AUTH, tenant_id: T, device_id: D_AUTH, memory_space: "business", device_proof: { challenge, signature: signDeviceProof(keyPair.privateKey, { purpose: "session", challenge }) } };
  const reply = await call(h, "POST", "/session/authorize", { body: { channel: "web", ...evidence } });
  return (reply.body["grant"] as { grant_token: string }).grant_token;
}

describe("A: flagg AV = main", () => {
  it("ALLE fire rutene finnes ikke (404, identisk med en ukjent sti), ingen rad opprettes, og de er ikke i den strenge per-IP-grensen", async () => {
    const unknown = await call(off, "POST", "/recovery/ukjent", { body: { kind: "lost_device" } });
    // `request_id` er unik per forespørsel; alt annet i 404-kroppen skal være identisk.
    const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(body).filter(([key]) => key !== "request_id"));
    expect(unknown.status).toBe(404);
    for (const path of ALL_PATHS) {
      const reply = await call(off, "POST", path, { body: { tenant_id: T, person_id: P_CONTACT, kind: "lost_device" } });
      expect(reply.status, path).toBe(404);
      expect(withoutRequestId(reply.body), path).toEqual(withoutRequestId(unknown.body));
    }
    expect(await rowsFor(P_CONTACT)).toEqual([]);
    expect(RECOVERY_MIN_RESPONSE_MS).toBe(800);
  });

  it("kontaktbytte-avbruddet finnes kun når tjenesten er koblet (`contacts`): uten den er stien 404 (identisk med main) selv med recovery PÅ, men de tre andre rutene finnes", async () => {
    const unknown = await call(uncontacted, "POST", "/recovery/ukjent", { body: {}, headers: freshIp() });
    const reply = await call(uncontacted, "POST", "/recovery/contact/cancel", { body: { tenant_id: T, contact_id: `rcn-${crypto.randomUUID()}`, token: `rct_${"1".repeat(48)}` }, headers: freshIp() });
    expect(reply.status).toBe(404);
    expect(reply.body["error"]).toBe(unknown.body["error"]);
    for (const path of ["/recovery/request", "/recovery/confirm", "/recovery/cancel"]) expect((await call(uncontacted, "POST", path, { body: {}, headers: freshIp() })).status, path).toBe(400);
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
    expect(transport.textsTo(SUBJECT_CHAT)[0]).toMatch(/bekreft-kode: rcf_[0-9a-f]{48}/);
    // en uautentisert start har ikke rørt noe (ingen nedgradering) og er ubekreftet
    expect(created?.contact_confirmed_at).toBeNull();
    // kilden er hashet (aldri en rå IP) og audit/rad har ingen kontakt eller token
    const source = (await adminPool.query("SELECT source_ref FROM recovery_requests WHERE tenant_id = $1 AND person_id = $2", [T, P_CONTACT])).rows[0].source_ref as string;
    expect(source).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify((await adminPool.query("SELECT payload, reason FROM audit_events WHERE tenant_id = $1", [T])).rows)).not.toMatch(/rct_|rcf_|920000222|910000111|127\.0\.0\.1|198\.51\.100/);
    expect(JSON.stringify((await adminPool.query("SELECT * FROM recovery_attempts WHERE tenant_id = $1", [T])).rows)).not.toMatch(/198\.51\.100|127\.0\.0\.1|person-mc4b/);
  });

  it("tidsmåling: en avvisning (ukjent konto) tar like lang tid som en vellykket start (utjevnet til minstetiden), og et velformet svar er aldri raskere enn den", async () => {
    // en egen konto med kontakt (P_AUTH brukes av den autentiserte veien og skal ikke ha en åpen recovery fra før)
    const timing = "person-mc4b-timing";
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [timing]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [timing, T]);
    contactValues.set(keyOf(timing), "920000666");
    const contactId = `rcn-${crypto.randomUUID()}`;
    await adminPool.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'system:test')", [T, contactId, timing, keyOf(timing)]);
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

  it("en INTERN FEIL (tjenesten kaster på alle kallene) gir det samme faste svaret for ALLE rutene og begge veiene for `request`: 202 { accepted: true }, minstetiden holdt, og feilteksten når aldri klienten", async () => {
    const token = await authorize(broken);
    const replies: Record<string, Reply> = {
      requestUnauthenticated: await request(broken, { tenant_id: T, person_id: P_CONTACT, kind: "lost_device" }),
      confirmUnauthenticated: await confirm(broken, { tenant_id: T, recovery_id: `rec-${crypto.randomUUID()}`, token: `rcf_${"1".repeat(48)}` }),
      cancelUnauthenticated: await cancel(broken, { tenant_id: T, recovery_id: `rec-${crypto.randomUUID()}`, token: `rct_${"1".repeat(48)}` }),
      contactCancel: await contactCancel(broken, { tenant_id: T, contact_id: `rcn-${crypto.randomUUID()}`, token: `rct_${"1".repeat(48)}` }),
      requestAuthenticated: await request(broken, { kind: "lost_device" }, { authorization: `Bearer ${token}` })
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

  it("kode-rutene (confirm, cancel, contact/cancel): 400 uten kontoinformasjon for manglende, ukjente og ugyldige felt; den GAMLE autentiserte avbruddskroppen `{ recovery_id }` er ikke lenger gyldig; spørringsparametre avvises; GET finnes ikke", async () => {
    const id = `rec-${crypto.randomUUID()}`;
    const contact = `rcn-${crypto.randomUUID()}`;
    const code = (prefix: string): string => `${prefix}_${"1".repeat(48)}`;
    const cases: Array<[typeof confirm, string, unknown[]]> = [
      [confirm, "confirm", [{}, [], "tekst", null, { tenant_id: T, recovery_id: id }, { recovery_id: id }, { tenant_id: T, recovery_id: id, token: code("rcf"), extra: 1 }, { tenant_id: "T ugyldig", recovery_id: id, token: code("rcf") }, { tenant_id: T, recovery_id: "rec-ugyldig", token: code("rcf") },
        { tenant_id: T, recovery_id: id, token: "x".repeat(200) }, { tenant_id: T, recovery_id: id, token: 5 }, { tenant_id: T, recovery_id: id, token: "k\u0000de" }]],
      [cancel, "cancel", [{}, { recovery_id: id }, { tenant_id: T, recovery_id: id }, { tenant_id: T, recovery_id: id, token: code("rct"), extra: 1 }, { tenant_id: T, recovery_id: contact, token: code("rct") }]],
      [contactCancel, "contact/cancel", [{}, { contact_id: contact }, { tenant_id: T, contact_id: contact }, { tenant_id: T, contact_id: contact, token: code("rct"), extra: 1 }, { tenant_id: T, contact_id: "rcn-ugyldig", token: code("rct") }, { tenant_id: T, contact_id: id, token: code("rct") },
        { tenant_id: T, recovery_id: id, token: code("rct") }]]
    ];
    for (const [route, name, bodies] of cases) {
      for (const body of bodies) {
        const reply = await route(on, body);
        expect(reply.status, `${name} ${JSON.stringify(body).slice(0, 80)}`).toBe(400);
        expect(Object.keys(reply.body).sort()).toEqual(["error", "request_id"]);
        expect(reply.body["error"]).toBe("malformed_request");
      }
    }
    for (const path of ["/recovery/confirm?tenant_id=annen", "/recovery/cancel?x=1", "/recovery/contact/cancel?x=1"]) {
      expect((await call(on, "POST", path, { body: { tenant_id: T, recovery_id: id, token: code("rcf") }, headers: freshIp() })).status, path).toBe(400);
    }
    for (const path of ["/recovery/confirm", "/recovery/cancel", "/recovery/contact/cancel"]) expect((await call(on, "GET", path)).status, path).toBe(404);
    // en Authorization-header (også en ugyldig) ignoreres på kode-rutene: koden er beviset, aldri en sesjon (en `limited` enhets passive grant kan hverken bekrefte eller avbryte)
    for (const route of [confirm, cancel]) {
      const reply = await route(on, { tenant_id: T, recovery_id: id, token: code(route === confirm ? "rcf" : "rct") }, { authorization: "Bearer grant-finnes-ikke" });
      expect(reply.status).toBe(202);
      expect(reply.body).toEqual({ accepted: true });
    }
    const contactReply = await contactCancel(on, { tenant_id: T, contact_id: contact, token: code("rct") }, { authorization: "Basic abc" });
    expect(contactReply.status).toBe(202);
    expect(contactReply.body).toEqual({ accepted: true });
  });
});

/** En person med en aktiv kontakt (verdien står hos hemmelighetsleverandøren) og EN betrodd enhet, så nedgraderingen kan måles. */
async function personWithContact(label: string, chat: string): Promise<{ person: string; device: string; chat: string }> {
  const person = `person-mc4b-${label}`;
  const device = `dev-mc4b-${label}`;
  await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
  await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [device, T, person, pem(keyPair)]);
  contactValues.set(keyOf(person), chat);
  const id = `rcn-${crypto.randomUUID()}`;
  await adminPool.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', '/recovery/contacts', $4, 'system:test')", [T, id, person, keyOf(person)]);
  await adminPool.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T, id]);
  return { person, device, chat };
}
const trustOf = async (device: string): Promise<string> => (await adminPool.query("SELECT trust_state FROM devices WHERE tenant_id = $1 AND device_id = $2", [T, device])).rows[0].trust_state as string;

describe("D: bekreftelse og avbrudd med engangskode", () => {
  it("bekreftelse (confirm) og avbrudd (cancel) med engangskodene fra meldingen: ALLTID 202 med samme kropp; feil kode og gjentakelse rører ingenting; først en riktig bekreftelse nedgraderer enhetene; avbrudd etter bekreftelse lar dem stå `limited`", async () => {
    const { person, device, chat } = await personWithContact("confirm", "920000555");
    transport.sent.length = 0;
    expect((await request(on, { tenant_id: T, person_id: person, kind: "lost_device" })).status).toBe(202);
    await settle();
    const [row] = await rowsFor(person);
    expect(row?.state).toBe("cooling_off");
    expect(row?.contact_confirmed_at).toBeNull();
    // den uautentiserte starten har ikke rørt enheten
    expect(await trustOf(device)).toBe("trusted");
    const text = transport.textsTo(chat)[0] ?? "";
    const cancelToken = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
    const confirmToken = /bekreft-kode: (rcf_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
    expect(cancelToken).not.toBe("");
    expect(confirmToken).not.toBe("");
    const recoveryId = row?.recovery_id ?? "";
    // feil bekreftelseskode, en avbryt-kode brukt som bekreftelse og en bekreftelseskode brukt som avbrudd: samme svar, ingenting endres
    const wrongConfirm = await confirm(on, { tenant_id: T, recovery_id: recoveryId, token: `rcf_${"0".repeat(48)}` });
    expect(wrongConfirm.status).toBe(202);
    expect(wrongConfirm.body).toEqual({ accepted: true });
    expect((await confirm(on, { tenant_id: T, recovery_id: recoveryId, token: cancelToken })).status).toBe(202);
    expect((await cancel(on, { tenant_id: T, recovery_id: recoveryId, token: confirmToken })).status).toBe(202);
    expect((await rowsFor(person))[0]?.contact_confirmed_at).toBeNull();
    expect((await rowsFor(person))[0]?.state).toBe("cooling_off");
    expect(await trustOf(device)).toBe("trusted");
    // riktig bekreftelse: bekreftet, enheten nedgradert; gjentakelsen er samme svar og endrer ingenting
    const right = await confirm(on, { tenant_id: T, recovery_id: recoveryId, token: confirmToken });
    expect(right.status).toBe(202);
    expect(right.body).toEqual(wrongConfirm.body);
    await settle();
    expect((await rowsFor(person))[0]?.contact_confirmed_at).toBeInstanceOf(Date);
    expect(await trustOf(device)).toBe("limited");
    const replay = await confirm(on, { tenant_id: T, recovery_id: recoveryId, token: confirmToken });
    expect(replay.status).toBe(202);
    expect(replay.body).toEqual(wrongConfirm.body);
    // avbrudd: feil kode først (ingen endring), så riktig (cancelled), så gjentakelse (samme svar)
    const wrong = await cancel(on, { tenant_id: T, recovery_id: recoveryId, token: `rct_${"0".repeat(48)}` });
    expect(wrong.status).toBe(202);
    expect((await rowsFor(person))[0]?.state).toBe("cooling_off");
    const cancelled = await cancel(on, { tenant_id: T, recovery_id: recoveryId, token: cancelToken });
    expect(cancelled.status).toBe(202);
    expect(cancelled.body).toEqual(wrong.body);
    expect((await rowsFor(person))[0]?.state).toBe("cancelled");
    const again = await cancel(on, { tenant_id: T, recovery_id: recoveryId, token: cancelToken });
    expect(again.status).toBe(202);
    expect(again.body).toEqual(wrong.body);
    // en bevisst avgjørelse (fiks-runde 1): etter bekreftet + avbrutt står enhetene `limited` til eieren gjenoppretter dem (`device-trust.sh restore`); automatisk gjenoppretting er DEFERRED
    expect(await trustOf(device)).toBe("limited");
    await settle();
  });

  it("avbrudd FØR bekreftelse: enheten har aldri vært nedgradert, og koden for bekreftelse virker ikke mot en avbrutt recovery", async () => {
    const { person, device, chat } = await personWithContact("cancelfirst", "920000556");
    transport.sent.length = 0;
    expect((await request(on, { tenant_id: T, person_id: person, kind: "lost_device" })).status).toBe(202);
    await settle();
    const [row] = await rowsFor(person);
    const text = transport.textsTo(chat)[0] ?? "";
    const recoveryId = row?.recovery_id ?? "";
    expect((await cancel(on, { tenant_id: T, recovery_id: recoveryId, token: /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "" })).status).toBe(202);
    expect((await rowsFor(person))[0]?.state).toBe("cancelled");
    expect((await confirm(on, { tenant_id: T, recovery_id: recoveryId, token: /bekreft-kode: (rcf_[0-9a-f]{48})/.exec(text)?.[1] ?? "" })).status).toBe(202);
    expect((await rowsFor(person))[0]?.contact_confirmed_at).toBeNull();
    expect(await trustOf(device)).toBe("trusted");
    await settle();
  });

  it("kontaktbyttets avbruddskode (`POST /recovery/contact/cancel`): den GAMLE kontakten får koden når en kontakt byttes; riktig kode fjerner det ventende byttet, feil kode og gjentakelse gir samme 202 uten å røre noe", async () => {
    const { person, chat } = await personWithContact("swap", "920000557");
    const oldContact = (await adminPool.query("SELECT contact_id FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active'", [T, person])).rows[0].contact_id as string;
    transport.sent.length = 0;
    // den NYE kontakten ligger under plass 1 (en egen hemmelighet per samtidig kontakt: den gamle kontakten under plass 0 beholder sin verdi og kan varsles om byttet)
    const composed = compose();
    const newKey = recoveryContactSecretKey(T, person, 1);
    contactValues.set(newKey, "920000558");
    const registered = await composed.contacts.register({ tenant_id: T, person_id: person, kind: "telegram", secret_path: "/recovery/contacts", secret_key: newKey, actor_ref: "system:test" });
    expect(registered).toMatchObject({ ok: true, state: "pending_change" });
    if (!registered.ok) return;
    const text = transport.sent.map((s) => s.text).find((t) => t.includes("avbryt-kode")) ?? "";
    const token = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
    expect(token).not.toBe("");
    expect(chat).toBe("920000557");
    const stateOf = async (id: string): Promise<string> => (await adminPool.query("SELECT state FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [T, id])).rows[0].state as string;
    expect(await stateOf(registered.contact_id)).toBe("pending_change");
    const wrong = await contactCancel(on, { tenant_id: T, contact_id: registered.contact_id, token: `rct_${"0".repeat(48)}` });
    expect(wrong.status).toBe(202);
    expect(wrong.body).toEqual({ accepted: true });
    expect(await stateOf(registered.contact_id)).toBe("pending_change");
    const right = await contactCancel(on, { tenant_id: T, contact_id: registered.contact_id, token });
    expect(right.status).toBe(202);
    expect(right.body).toEqual(wrong.body);
    expect(await stateOf(registered.contact_id)).toBe("removed");
    expect(await stateOf(oldContact)).toBe("active");
    const replay = await contactCancel(on, { tenant_id: T, contact_id: registered.contact_id, token });
    expect(replay.status).toBe(202);
    expect(replay.body).toEqual(wrong.body);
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
    // en autentisert start har ingen bekreftelseskode og er ikke «ubekreftet»: enhetene nedgraderes ved start
    expect(rows[0]?.confirm_token_hash).toBeNull();
    expect((await adminPool.query("SELECT trust_state FROM devices WHERE tenant_id = $1 AND device_id = $2", [T, D_AUTH])).rows[0].trust_state).toBe("limited");
  });

  it("det finnes INGEN autentisert avbruddsvei (reviewer A R2/MEDIUM-1): subjektets egen grant kan ikke avbryte (en `limited` enhets passive grant ville kunne avbryte offerets legitime recovery); den gamle kroppen `{ recovery_id }` er 400, og kroppen med kode er uavhengig av grantet", async () => {
    const token = await authorize(on);
    const [row] = await rowsFor(P_AUTH);
    expect(row?.state).not.toBe("cancelled");
    const old = await cancel(on, { recovery_id: row?.recovery_id ?? "" }, { authorization: `Bearer ${token}` });
    expect(old.status).toBe(400);
    expect((await rowsFor(P_AUTH))[0]?.state).not.toBe("cancelled");
    // med et riktig bygget kodeløst forsøk (feil kode) og et grant: grantet hjelper ikke
    const guess = await cancel(on, { tenant_id: T, recovery_id: row?.recovery_id ?? "", token: `rct_${"2".repeat(48)}` }, { authorization: `Bearer ${token}` });
    expect(guess.status).toBe(202);
    expect((await rowsFor(P_AUTH))[0]?.state).not.toBe("cancelled");
  });

  it("en ugyldig Authorization er aldri en stille uautentisert forespørsel: feil form 401, ukjent grant 403 (kun `request`; kode-rutene ignorerer headeren)", async () => {
    for (const header of ["Bearer", "Basic abc", "Bearer a b", "bearer x", "Bearer " + "x".repeat(600)]) {
      expect((await request(on, { kind: "lost_device" }, { authorization: header })).status, header.slice(0, 20)).toBe(401);
    }
    expect((await request(on, { kind: "lost_device" }, { authorization: "Bearer grant-finnes-ikke" })).status).toBe(403);
  });
});

describe("G: minstekrav til en autentisert start (A-M2; WP-SECFIX6, R11): step-up (enhetssignert økt) OG en `trusted` enhet", () => {
  /** Et grant med gitt styrke for en NY person (aktiv kontakt, betrodd enhet, sesjon). Grantet utstedes direkte (`issueOn`: en annen styrke enn `signed` har ingen utstedelsesrute i denne harnessen) og verifiseres av den ekte serveren. */
  async function grantFor(label: string, strength: "passive" | "active" | "signed", chat: string, channel: "web" | "telegram" = "web"): Promise<{ person: string; device: string; token: string; chat: string }> {
    const base = await personWithContact(label, chat);
    const session = `sess-mc4b-${label}`;
    await adminPool.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, $5, $4)", [session, T, base.person, base.device, channel]);
    const grants = new SessionGrantService(appPool);
    const issued = await withTenantTransaction(appPool, T, (client) =>
      grants.issueOn(client, { tenant_id: T, person_id: base.person, device_id: base.device, session_id: session, memory_space: "business", channel, auth_strength: strength, device_key_fingerprint: fingerprintPem(pem(keyPair)) })
    );
    return { ...base, token: issued.grant_token };
  }
  /** Nedgraderer en enhet som eieren ville gjort (admin; setter tillatelsen databasevakten krever). */
  async function limitDevice(device: string): Promise<void> {
    const client = await adminPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.device_trust_change', 'on', true)");
      await client.query("UPDATE devices SET trust_state = 'limited', trust_state_source = 'owner', trust_reason_code = 'owner_downgraded', trust_changed_by = 'person:test' WHERE tenant_id = $1 AND device_id = $2", [T, device]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  }
  const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(body).filter(([key]) => key !== "request_id"));

  it("(N6 snudd) et PASSIVT grant (klasse A: lesing) kan ikke starte en recovery: 403 `step_up_required` med kun `error` og `request_id`, ingen rad, INGEN nedgradering og ingen varsel; den uautentiserte, kontaktbekreftede veien står åpen for personen", async () => {
    const weak = await grantFor("g-passive", "passive", "920000801");
    transport.sent.length = 0;
    const reply = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${weak.token}` });
    await settle();
    expect(reply.status).toBe(403);
    expect(reply.body["error"]).toBe("step_up_required");
    expect(Object.keys(reply.body).sort()).toEqual(["error", "request_id"]);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(await rowsFor(weak.person)).toEqual([]);
    expect(await trustOf(weak.device)).toBe("trusted");
    expect(transport.sent).toEqual([]);
    // personen med kun svake sesjoner bruker den uautentiserte veien (kontaktinnehaveren bekrefter): den virker som før
    expect((await request(on, { tenant_id: T, person_id: weak.person, kind: "lost_device" })).status).toBe(202);
    await settle();
    expect((await rowsFor(weak.person)).map((r) => r.initiated_via)).toEqual(["unauthenticated_web"]);
    expect(await trustOf(weak.device)).toBe("trusted");
  });

  it("et `signed` grant (enhetssignert økt fra en eier-kanal) på en `trusted` enhet starter recovery (202, rad, enhetene nedgraderes ved start)", async () => {
    const strong = await grantFor("g-signed", "signed", "920000803");
    transport.sent.length = 0;
    const reply = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${strong.token}` });
    await settle();
    expect(reply.status).toBe(202);
    expect(reply.body).toEqual({ accepted: true });
    expect((await rowsFor(strong.person)).map((r) => [r.kind, r.initiated_via])).toEqual([["lost_device", "authenticated_session"]]);
    expect(await trustOf(strong.device)).toBe("limited");
    expect(transport.textsTo("920000803")).toHaveLength(1);
  });

  it("WP-SECFIX6 (R11): et `active` grant på en `trusted` enhet har ikke step-up: samme 403 `step_up_required` som for et passivt grant, ingen rad, ingen nedgradering og ingen varsel", async () => {
    const active = await grantFor("g-active", "active", "920000802");
    const passive = await grantFor("g-passive3", "passive", "920000808");
    transport.sent.length = 0;
    const denied = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${active.token}` });
    const weak = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${passive.token}` });
    await settle();
    expect(denied.status).toBe(403);
    expect(denied.body["error"]).toBe("step_up_required");
    expect(Object.keys(denied.body).sort()).toEqual(["error", "request_id"]);
    expect(withoutRequestId(denied.body)).toEqual(withoutRequestId(weak.body));
    expect(await rowsFor(active.person)).toEqual([]);
    expect(await trustOf(active.device)).toBe("trusted");
    expect(transport.sent).toEqual([]);
    // en person uten signert enhetsøkt bruker den uautentiserte, kontaktbekreftede veien: den virker som før
    expect((await request(on, { tenant_id: T, person_id: active.person, kind: "lost_device" })).status).toBe(202);
    await settle();
    expect((await rowsFor(active.person)).map((r) => r.initiated_via)).toEqual(["unauthenticated_web"]);
    expect(await trustOf(active.device)).toBe("trusted");
  });

  it("WP-SECFIX6 (R11): et `signed` grant fra en kanal som ikke er en eier-kanal har heller ikke step-up: samme 403, ingenting rørt", async () => {
    const offChannel = await grantFor("g-offchannel", "signed", "920000809", "telegram");
    transport.sent.length = 0;
    const reply = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${offChannel.token}` });
    await settle();
    expect(reply.status).toBe(403);
    expect(reply.body["error"]).toBe("step_up_required");
    expect(await rowsFor(offChannel.person)).toEqual([]);
    expect(await trustOf(offChannel.device)).toBe("trusted");
    expect(transport.sent).toEqual([]);
  });

  it("et sterkt grant på en enhet som IKKE er `trusted` (limited: tapt eller stjålet etter en tidligere recovery) kan heller ikke starte: samme 403, samme kropp som for et passivt grant, ingenting rørt", async () => {
    const strongButLimited = await grantFor("g-limited", "signed", "920000804");
    await limitDevice(strongButLimited.device);
    const passive = await grantFor("g-passive2", "passive", "920000805");
    transport.sent.length = 0;
    const limited = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${strongButLimited.token}` });
    const weak = await request(on, { kind: "lost_device" }, { authorization: `Bearer ${passive.token}` });
    await settle();
    expect(limited.status).toBe(403);
    expect(weak.status).toBe(403);
    // INGEN årsak i svaret: begge svarene er byte-like (bortsett fra den unike `request_id`), så kalleren ikke lærer at en enhet er nedgradert
    expect(withoutRequestId(limited.body)).toEqual(withoutRequestId(weak.body));
    expect(await rowsFor(strongButLimited.person)).toEqual([]);
    expect(await rowsFor(passive.person)).toEqual([]);
    expect(await trustOf(strongButLimited.device)).toBe("limited");
    expect(transport.sent).toEqual([]);
  });

  it("(fail closed) en feil i enhetsoppslaget starter ALDRI recoveryen: med `deviceTrusted` som kaster og `request` som spion kalles `request` aldri og svaret er det faste 202 (ingen 403, ingen feiltekst); kontroll: når oppslaget lykkes kalles `request` nøyaktig én gang", async () => {
    const strong = await grantFor("g-lookup-fails", "signed", "920000807");
    const calls: Array<Record<string, unknown>> = [];
    const spy = (trusted: () => Promise<boolean>): RecoveryApiDeps["service"] => ({
      request: (input: Record<string, unknown>) => {
        calls.push(input);
        return Promise.resolve({ ok: false, code: "membership_unusable" });
      },
      advance: boom, cancelWithToken: boom, confirmWithToken: boom, deviceTrusted: trusted
    }) as unknown as RecoveryApiDeps["service"];
    const failing = await startHarness({ recovery: true, service: spy(boom) });
    try {
      const reply = await request(failing, { kind: "lost_device" }, { authorization: `Bearer ${strong.token}` });
      await settle();
      expect(reply.status).toBe(202);
      expect(reply.body).toEqual({ accepted: true });
      expect(calls).toEqual([]);
      expect(await rowsFor(strong.person)).toEqual([]);
      expect(await trustOf(strong.device)).toBe("trusted");
    } finally {
      await new Promise<void>((resolve) => failing.server.close(() => resolve()));
    }
    const working = await startHarness({ recovery: true, service: spy(() => Promise.resolve(true)) });
    try {
      expect((await request(working, { kind: "lost_device" }, { authorization: `Bearer ${strong.token}` })).status).toBe(202);
      await settle();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ tenant_id: T, person_id: strong.person, kind: "lost_device", via: "authenticated_session" });
    } finally {
      await new Promise<void>((resolve) => working.server.close(() => resolve()));
    }
  });

  it("kontrakten for avvisningen: kroppen valideres FØR kravet (en misformet kropp er fortsatt 400), og en ugyldig/ukjent Authorization er uendret 401/403 `identity_denied`", async () => {
    const weak = await grantFor("g-order", "passive", "920000806");
    const malformed = await request(on, { kind: "lost_device", person_id: "p" }, { authorization: `Bearer ${weak.token}` });
    expect(malformed.status).toBe(400);
    expect(malformed.body["error"]).toBe("malformed_request");
    expect((await request(on, { kind: "lost_device" }, { authorization: "Bearer grant-finnes-ikke" })).body["error"]).toBe("identity_denied");
  });
});

describe("H: varslene om en bekreftelse eller et avbrudd går i bakgrunnen (A-L1): en treg transport gjør ikke svaret til en riktig kode tregere enn svaret til en gal kode", () => {
  /** En transport med fast forsinkelse per melding (en ekte SMS-/Telegram-leveranse tar sekunder). */
  class SlowTransport extends FakeRecoveryTransport {
    override async send(...args: Parameters<FakeRecoveryTransport["send"]>): ReturnType<FakeRecoveryTransport["send"]> {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      return super.send(...args);
    }
  }
  const textOf = (via: FakeRecoveryTransport, chat: string, needle: string): string => via.textsTo(chat).find((t) => t.includes(needle)) ?? "";

  it("riktig bekreftelseskode og riktig avbryt-kode svarer innen minstetiden selv med 1,2 s per melding (gal kode og riktig kode er ikke målbart ulike), og varslene om utfallet LEVERES likevel, etter svaret", async () => {
    const slowTransport = new SlowTransport();
    const slowComposed = compose(slowTransport);
    const slow = await startHarness({ recovery: true, service: slowComposed.service, contacts: slowComposed.contacts });
    try {
      const { person, chat } = await personWithContact("slow", "920000777");
      expect((await request(slow, { tenant_id: T, person_id: person, kind: "lost_device" })).status).toBe(202);
      await settle();
      const [row] = await rowsFor(person);
      expect(row?.state).toBe("cooling_off");
      const startText = textOf(slowTransport, chat, "avbryt-kode");
      const confirmToken = /bekreft-kode: (rcf_[0-9a-f]{48})/.exec(startText)?.[1] ?? "";
      const cancelToken = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(startText)?.[1] ?? "";
      expect(confirmToken).not.toBe("");
      const recoveryId = row?.recovery_id ?? "";
      const countSubject = (): number => slowTransport.textsTo(chat).length;
      expect(countSubject()).toBe(1);

      // bekreftelse: gal kode (sender aldri noe) mot riktig kode (varsler plattformen og subjektet, 1,2 s per melding hvis det skjedde i svaret)
      const wrong = await confirm(slow, { tenant_id: T, recovery_id: recoveryId, token: `rcf_${"0".repeat(48)}` });
      const right = await confirm(slow, { tenant_id: T, recovery_id: recoveryId, token: confirmToken });
      expect(wrong.status).toBe(202);
      expect(right.status).toBe(202);
      expect(right.body).toEqual(wrong.body);
      expect(wrong.ms).toBeGreaterThanOrEqual(MIN_MS - 15);
      expect(right.ms).toBeGreaterThanOrEqual(MIN_MS - 15);
      expect(right.ms).toBeLessThan(MIN_MS + 700);
      expect(right.ms - wrong.ms).toBeLessThan(500);
      // etterarbeidet er IKKE tapt: BEKREFTET-varslene kommer (plattform og subjekt) når bakgrunnsarbeidet er ferdig
      await settle();
      expect((await rowsFor(person))[0]?.contact_confirmed_at).toBeInstanceOf(Date);
      expect(textOf(slowTransport, PLATFORM_CHAT, "BEKREFTET")).not.toBe("");
      expect(textOf(slowTransport, chat, "BEKREFTET")).not.toBe("");

      // avbrudd: det samme
      const wrongCancel = await cancel(slow, { tenant_id: T, recovery_id: recoveryId, token: `rct_${"0".repeat(48)}` });
      const rightCancel = await cancel(slow, { tenant_id: T, recovery_id: recoveryId, token: cancelToken });
      expect(rightCancel.body).toEqual(wrongCancel.body);
      expect(rightCancel.ms).toBeLessThan(MIN_MS + 700);
      expect(rightCancel.ms - wrongCancel.ms).toBeLessThan(500);
      await settle();
      expect((await rowsFor(person))[0]?.state).toBe("cancelled");
      expect(textOf(slowTransport, PLATFORM_CHAT, "AVBRUTT")).not.toBe("");
      expect(textOf(slowTransport, chat, "AVBRUTT")).not.toBe("");
    } finally {
      await new Promise<void>((resolve) => slow.server.close(() => resolve()));
    }
  }, 60_000);
});

describe("F: den strenge per-IP-grensen", () => {
  it("HVER av de fire rutene har sin egen teller (som AUTH_ROUTES): den 4. innen minuttet er 429 med retry-after; en annen sti påvirkes ikke", async () => {
    const results: number[] = [];
    for (let i = 0; i < 5; i += 1) results.push((await call(limited, "POST", "/recovery/request", { body: { kind: "nope" } })).status);
    expect(results.slice(0, 3)).toEqual([400, 400, 400]);
    expect(results.slice(3)).toEqual([429, 429]);
    for (const path of ["/recovery/cancel", "/recovery/confirm", "/recovery/contact/cancel"]) {
      const others: number[] = [];
      for (let i = 0; i < 4; i += 1) others.push((await call(limited, "POST", path, { body: {} })).status);
      expect(others, path).toEqual([400, 400, 400, 429]);
    }
    const limitedReply = await call(limited, "POST", "/recovery/request", { body: { kind: "nope" } });
    expect(limitedReply.status).toBe(429);
    expect(limitedReply.headers.get("retry-after")).not.toBeNull();
    // uten flagget er stiene ikke i grensen (404 hver gang, aldri 429)
    const offResults: number[] = [];
    for (let i = 0; i < 6; i += 1) for (const path of ALL_PATHS) offResults.push((await call(off, "POST", path, { body: {} })).status);
    expect(new Set(offResults)).toEqual(new Set([404]));
  });

  it("kontaktbytte-avbruddet er KUN i den strenge grensen når det finnes: uten `contacts` er stien 404 hver gang (aldri 429), mens de andre tre stiene i samme harness har grensen", async () => {
    const results: number[] = [];
    for (let i = 0; i < 6; i += 1) results.push((await call(uncontacted, "POST", "/recovery/contact/cancel", { body: {} })).status);
    expect(new Set(results)).toEqual(new Set([404]));
    const strict: number[] = [];
    for (let i = 0; i < 4; i += 1) strict.push((await call(uncontacted, "POST", "/recovery/confirm", { body: {} })).status);
    expect(strict).toEqual([400, 400, 400, 429]);
  });

  it("uten flagget er stiene ALDRI i den strenge grensen, selv når grensen faktisk er streng: kontrollen (en autentiseringsrute) får 429 etter tre kall, mens alle fire recovery-stiene gir 404 hver eneste gang", async () => {
    const control: number[] = [];
    for (let i = 0; i < 5; i += 1) control.push((await call(offLimited, "POST", "/devices/challenge", { body: { device_id: "dev-finnes-ikke" } })).status);
    expect(control.slice(3)).toEqual([429, 429]);
    const results: number[] = [];
    for (let i = 0; i < 6; i += 1) for (const path of ALL_PATHS) results.push((await call(offLimited, "POST", path, { body: { kind: "lost_device" } })).status);
    expect(new Set(results)).toEqual(new Set([404]));
    expect(results).toHaveLength(24);
  });
});
