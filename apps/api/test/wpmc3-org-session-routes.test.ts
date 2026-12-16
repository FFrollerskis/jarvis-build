import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type IdpHealthState } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceEnrollmentService, DeviceService, IdentityService, MessageStore, OrgSessionService, SessionGrantService, SessionService, VoiceSessionAuthority,
  createPool, fingerprintPem, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-MC3 K5/K7/K3 (HF3 MC-3): `POST /session/switch-org` og `GET /me/memberships` ENDE-TIL-ENDE mot EKTE `createApiServer()` og EKTE Postgres (runtime-rolle, RLS).
 *  A. flagg AV: rutene finnes ikke (404 identisk med main), er ikke i den strenge per-IP-grensen, og identiteten på grant-ruter har ingen nye nøkler.
 *  B. flagg PÅ: switch-ende-til-ende (ekte `/devices/challenge` + `/session/authorize`), identitet kun fra grantet, tampering (header/body/URL kan aldri bytte tenant), klientsikre avslag, replay etter endret medlemskap, step-up, IdP-degradert regel.
 *  C. `/me/memberships`: Bearer-header, ingen spørringsparametere, kun brukbare medlemskap og klientsikre felt.
 *  D. K6: en jobb kan ikke startes under en annen tenant enn grantets.
 */
const PERSON = "person-mc3r";
const STRANGER = "person-mc3r-stranger";
const T_A = "tenant-mc3r-a";
const T_B = "tenant-mc3r-b";
const T_X = "tenant-mc3r-x"; // ekstern organisasjon
const T_S = "tenant-mc3r-susp"; // suspendert medlemskap
const T_F = "tenant-mc3r-foreign"; // en annen persons organisasjon
const D_A = "dev-mc3r-a";
const D_B = "dev-mc3r-b";
const D_X = "dev-mc3r-x";
const D_S = "dev-mc3r-s";

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let keyPair: ReturnType<typeof generateKeyPairSync>;
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

interface Harness {
  baseUrl: string;
  server: ReturnType<typeof createApiServer>;
  devices: DeviceService;
  grants: SessionGrantService;
  seen: Array<{ identity: Record<string, unknown>; action: string }>;
}

async function startHarness(opts: { orgSessions: boolean; idp?: IdpHealthState; authLimit?: number; apiOff?: boolean }): Promise<Harness> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: appPool, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(appPool);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(appPool, { membershipV2: true });
  const sessions = new SessionService(appPool);
  const devices = new DeviceService(appPool);
  const grants = new SessionGrantService(appPool, { ...(opts.orgSessions ? { orgSessions: true } : {}), ...(opts.idp !== undefined ? { idpHealth: { current: () => opts.idp as IdpHealthState } } : {}) });
  const authorityDeps = { pool: appPool, devices, sessions, identity, grants };
  const seen: Harness["seen"] = [];
  const orgs = new OrgSessionService({ pool: appPool, devices, sessions, identity, grants, stepUpSatisfied: (id) => ownerStepUpDenial(id) === undefined });
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: opts.authLimit ?? 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants,
    enrollment: new DeviceEnrollmentService({ pool: appPool, devices, grants }),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    executive: { gateway: { execute: async (req: { identity: Record<string, unknown>; action: string }) => { seen.push({ identity: { ...req.identity }, action: req.action }); return { ok: true, data: {} }; } } as never },
    policy, worker,
    tasks: new TaskService(appPool, queue, policy),
    conversation: new ConversationEngine({ messages: new MessageStore(appPool), context: new ContextBuilder(appPool), gateway, tasks: new TaskService(appPool, queue, policy), worker, trace }),
    // `apiOff`: grant-tjenesten er org-bundet, men api-delen (ruter, identitetsfelt) er AV: differensialkontroll for `resolveFromGrant`.
    ...(opts.orgSessions && opts.apiOff !== true ? { orgSessions: { service: orgs } } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, devices, grants, seen };
}

let on: Harness;
let off: Harness;
let degraded: Harness;
let limited: Harness;

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc3r-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_mc3r LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_mc3r");
  keyPair = generateKeyPairSync("ed25519");
  const publicPem = pem(keyPair);
  await adminPool.query(`INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'Person'), ('${STRANGER}', 'Fremmed')`);
  for (const [tenant, kind] of [[T_A, "business"], [T_B, "business"], [T_X, "business"], [T_S, "business"], [T_F, "business"]] as const) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, $3)", [tenant, `Navn ${tenant}`, kind]);
    await adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
  }
  for (const [tenant, device, status] of [[T_A, D_A, "active"], [T_B, D_B, "active"], [T_X, D_X, "active"], [T_S, D_S, "suspended"]] as const) {
    await adminPool.query(`INSERT INTO person_tenants (person_id, tenant_id, status, status_reason) VALUES ($1, $2, $3, ${status === "suspended" ? "'test'" : "NULL"})`, [PERSON, tenant, status]);
    await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [device, tenant, PERSON, publicPem]);
  }
  await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [STRANGER, T_F]);
  await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('org-a', $1, 'A', 'owner_controlled'), ('org-b', $2, 'B', 'owner_controlled'), ('org-x', $3, 'X', 'external')", [T_A, T_B, T_X]);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc3r", password: "pw2" });
  on = await startHarness({ orgSessions: true });
  off = await startHarness({ orgSessions: false });
  degraded = await startHarness({ orgSessions: true, idp: "degraded_long" });
  limited = await startHarness({ orgSessions: true, authLimit: 3 });
}, 300_000);

afterAll(async () => {
  for (const h of [on, off, degraded, limited]) if (h) await new Promise<void>((resolve) => h.server.close(() => resolve()));
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

interface Reply { status: number; body: Record<string, unknown> }
async function call(h: Harness, method: "GET" | "POST", path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  const res = await fetch(`${h.baseUrl}${path}`, {
    method,
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Ekte enhetsbevis: `/devices/challenge` + signatur -> `/session/authorize` (alltid `signed`). */
async function authorize(h: Harness, tenant: string, device: string, path = "/session/authorize"): Promise<Reply> {
  // WP-SECFIX2 (F1-5): beviset er bundet til formålet: `voice_session` for taleruten, ellers `session`.
  const purpose = path === "/voice/session/authorize" ? "voice_session" : "session";
  const issued = await call(h, "POST", "/devices/challenge", { body: { device_id: device, purpose } });
  const challenge = issued.body["challenge"];
  if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}`);
  const evidence = { person_id: PERSON, tenant_id: tenant, device_id: device, memory_space: "business", device_proof: { challenge, signature: signDeviceProof(keyPair.privateKey, { purpose, challenge }) } };
  return call(h, "POST", path, { body: path === "/voice/session/authorize" ? evidence : { channel: "web", ...evidence } });
}
const tokenOf = (r: Reply): string => (r.body["grant"] as { grant_token: string }).grant_token;
const switchTo = (h: Harness, token: string, target: unknown, extra: Record<string, unknown> = {}): Promise<Reply> => call(h, "POST", "/session/switch-org", { body: { grant_token: token, target_tenant_id: target, ...extra } });
const query = (h: Harness, token: string, headers: Record<string, string> = {}): Promise<Reply> => call(h, "POST", "/executive/query", { body: { grant_token: token, action: "get_attention_queue" }, headers });

/** Et ikke-signert grant (active) i tenant A for step-up-tester. */
async function activeGrant(h: Harness, tenant = T_A, device = D_A): Promise<string> {
  const { withTenantTransaction } = await import("@jarvis/core");
  const fp = fingerprintPem(pem(keyPair));
  const sess = (await adminPool.query("SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active' LIMIT 1", [tenant, PERSON])).rows[0]?.session_id as string | undefined;
  const sessionId = sess ?? `sess-mc3r-${tenant}`;
  if (sess === undefined) await adminPool.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [sessionId, tenant, PERSON, device]);
  const issued = await withTenantTransaction(appPool, tenant, (client) => h.grants.issueOn(client, { tenant_id: tenant, person_id: PERSON, device_id: device, session_id: sessionId, memory_space: "business", channel: "web", auth_strength: "active", device_key_fingerprint: fp }));
  return issued.grant_token;
}

describe("A: flagg AV = main", () => {
  it("rutene finnes ikke: 404 identisk med et ukjent navn, også med et gyldig grant", async () => {
    const token = tokenOf(await authorize(off, T_A, D_A));
    // (request_id er unik per forespørsel; resten av svaret skal være likt)
    const shape = (r: Reply): { status: number; keys: string[]; error: unknown } => ({ status: r.status, keys: Object.keys(r.body).sort(), error: r.body["error"] });
    const unknown = await call(off, "POST", "/session/finnes-ikke", { body: { grant_token: token } });
    expect(unknown.status).toBe(404);
    const sw = await switchTo(off, token, T_B);
    expect(shape(sw)).toEqual(shape(unknown));
    const unknownGet = await call(off, "GET", "/me/finnes-ikke");
    expect(unknownGet.status).toBe(404);
    const me = await call(off, "GET", "/me/memberships", { headers: { authorization: `Bearer ${token}` } });
    expect(shape(me)).toEqual(shape(unknownGet));
    // og ingenting er skrevet i måltenanten
    expect((await adminPool.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [T_B])).rows[0].n).toBe(0);
  });

  it("`/session/switch-org` og `/me/memberships` er IKKE i den strenge per-IP-grensen med flagget AV (404 hver gang, aldri 429)", async () => {
    const strictOff = await startHarness({ orgSessions: false, authLimit: 2 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 8; i += 1) statuses.push((await switchTo(strictOff, "grt_x", T_B)).status);
      expect(new Set(statuses)).toEqual(new Set([404]));
      const memberships: number[] = [];
      for (let i = 0; i < 8; i += 1) memberships.push((await call(strictOff, "GET", "/me/memberships")).status);
      expect(new Set(memberships)).toEqual(new Set([404]));
      // kontroll: en eksisterende autentiseringsrute ER begrenset (grensen er reell)
      const auth: number[] = [];
      for (let i = 0; i < 6; i += 1) auth.push((await call(strictOff, "POST", "/devices/challenge", { body: { device_id: "ukjent" } })).status);
      expect(auth).toContain(429);
    } finally {
      await new Promise<void>((resolve) => strictOff.server.close(() => resolve()));
    }
  });

  it("identiteten som når en grant-rute har NØYAKTIG main sine nøkler (ingen epoke/policyversjon), og `/session/authorize` svarer uten dem", async () => {
    const authorized = await authorize(off, T_A, D_A);
    expect(authorized.status).toBe(200);
    expect(Object.keys(authorized.body["identity"] as object).sort()).toEqual(["auth_strength", "channel", "device_id", "memory_space_id", "person_id", "session_id", "tenant_id"]);
    off.seen.length = 0;
    expect((await query(off, tokenOf(authorized))).status).toBe(200);
    expect(Object.keys(off.seen[0]?.identity ?? {}).sort()).toEqual(["auth_strength", "channel", "device_id", "memory_space_id", "person_id", "session_id", "tenant_id"]);
    expect((await adminPool.query("SELECT membership_epoch, policy_version FROM session_grants WHERE grant_id = $1", [(await import("@jarvis/core")).grantIdFromToken(tokenOf(authorized))])).rows[0]).toEqual({ membership_epoch: null, policy_version: null });
  });
});

describe("A2: org-feltene på identiteten følger api-delen (`deps.orgSessions`), ikke bare at grantet bærer en epoke", () => {
  it("en org-bundet grant-tjeneste UTEN api-delen: identiteten har ingen epoke/policyversjon, og ruten finnes ikke (differensial mot main)", async () => {
    const mixed = await startHarness({ orgSessions: true, apiOff: true });
    try {
      const token = tokenOf(await authorize(mixed, T_A, D_A));
      expect((await adminPool.query("SELECT membership_epoch FROM session_grants WHERE grant_id = $1", [(await import("@jarvis/core")).grantIdFromToken(token)])).rows[0].membership_epoch).not.toBeNull();
      mixed.seen.length = 0;
      expect((await query(mixed, token)).status).toBe(200);
      expect(Object.keys(mixed.seen[0]?.identity ?? {}).sort()).toEqual(["auth_strength", "channel", "device_id", "memory_space_id", "person_id", "session_id", "tenant_id"]);
      expect((await switchTo(mixed, token, T_B)).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => mixed.server.close(() => resolve()));
    }
  });
});

describe("B: flagg PÅ - switch ende-til-ende", () => {
  it("et ekte signert kilde-grant bytter til måltenanten: nytt grant (annen tenant, annen enhet, epoke-bundet), identiteten som når ruter bærer epoken, og kilde-grantet gjelder fortsatt", async () => {
    const authorized = await authorize(on, T_A, D_A);
    expect(authorized.status).toBe(200);
    const source = tokenOf(authorized);
    const switched = await switchTo(on, source, T_B);
    expect(switched.status).toBe(200);
    expect(switched.body["ok"]).toBe(true);
    const grant = switched.body["grant"] as Record<string, unknown>;
    expect(Object.keys(grant).sort()).toEqual(["auth_strength", "channel", "device_id", "expires_at_ms", "grant_token", "memory_space", "person_id", "session_id", "tenant_id"]);
    expect(grant["tenant_id"]).toBe(T_B);
    expect(grant["device_id"]).toBe(D_B);
    expect(grant["auth_strength"]).toBe("signed");
    expect(grant["session_id"]).toBe(switched.body["session_id"]);
    expect((grant["expires_at_ms"] as number)).toBeLessThanOrEqual((authorized.body["grant"] as { expires_at_ms: number }).expires_at_ms);
    // identiteten i svaret er den vanlige kontrakten: aldri epoke eller medlemskapsdetaljer
    expect(Object.keys(switched.body["identity"] as object).sort()).toEqual(["auth_strength", "channel", "device_id", "memory_space_id", "person_id", "session_id", "tenant_id"]);
    expect(JSON.stringify(switched.body)).not.toMatch(/epoch|policy_version|membership/i);

    on.seen.length = 0;
    expect((await query(on, grant["grant_token"] as string)).status).toBe(200);
    expect(on.seen[0]?.identity).toMatchObject({ tenant_id: T_B, device_id: D_B, person_id: PERSON, memory_space_id: "business", membership_epoch: 1 });
    expect("policy_version" in (on.seen[0]?.identity ?? {})).toBe(false);
    // kilde-grantet er IKKE revokert
    on.seen.length = 0;
    expect((await query(on, source)).status).toBe(200);
    expect(on.seen[0]?.identity).toMatchObject({ tenant_id: T_A, device_id: D_A, membership_epoch: 1 });
  });

  it("klient-sendt tenant i body, header eller URL kan ALDRI bytte tenant: identitet kun fra grantet", async () => {
    const source = tokenOf(await authorize(on, T_A, D_A));
    // body: hvert identitetsfelt -> 400 identity_field_forbidden (også `tenant_id` ved siden av `target_tenant_id`)
    for (const [key, value] of Object.entries({ tenant_id: T_B, person_id: STRANGER, device_id: D_B, session_id: "s", channel: "api", auth_strength: "signed", memory_space: "business", memory_space_id: "business", delegation_id: "x", identity: { tenant_id: T_B } })) {
      const reply = await switchTo(on, source, T_B, { [key]: value });
      expect(reply.status, key).toBe(400);
      expect(reply.body["error"], key).toBe("identity_field_forbidden");
    }
    const unknown = await switchTo(on, source, T_B, { slug: "b", org: "b" });
    expect(unknown.status).toBe(400);
    expect(unknown.body["reason"]).toBe("unknown_field");
    // URL: spørringsparametere avvises (identitetsnøkkel -> identity_field_forbidden, ellers unknown_field)
    const q1 = await call(on, "POST", `/session/switch-org?tenant_id=${T_B}`, { body: { grant_token: source, target_tenant_id: T_B } });
    expect([q1.status, q1.body["error"]]).toEqual([400, "identity_field_forbidden"]);
    const q2 = await call(on, "POST", "/session/switch-org?x=1", { body: { grant_token: source, target_tenant_id: T_B } });
    expect([q2.status, q2.body["reason"]]).toEqual([400, "unknown_field"]);
    // header: `x-tenant-id` er uten virkning (målet er alltid kroppens `target_tenant_id`; «nåværende» org er alltid grantets)
    const viaHeader = await call(on, "POST", "/session/switch-org", { body: { grant_token: source, target_tenant_id: T_B }, headers: { "x-tenant-id": T_X, "x-org-slug": "x", "x-jarvis-tenant": T_X } });
    expect(viaHeader.status).toBe(200);
    expect((viaHeader.body["grant"] as { tenant_id: string }).tenant_id).toBe(T_B);
    on.seen.length = 0;
    expect((await query(on, source, { "x-tenant-id": T_B, "x-org-slug": "b" })).status).toBe(200);
    expect(on.seen[0]?.identity["tenant_id"]).toBe(T_A);
    // et gyldig grant for A kan aldri hente B-data uten å bytte: ingen rute leser noen annen tenant enn grantets
    expect(on.seen[0]?.identity["tenant_id"]).not.toBe(T_B);
  });

  it("ugyldig kropp og grant: 401 uten grant, 400 for manglende/ugyldig måltenant, 403 identity_denied for ukjent token", async () => {
    expect((await call(on, "POST", "/session/switch-org", { body: { target_tenant_id: T_B } })).status).toBe(401);
    expect((await call(on, "POST", "/session/switch-org", { body: [1] })).status).toBe(400);
    const source = tokenOf(await authorize(on, T_A, D_A));
    for (const target of [undefined, null, "", 7, {}, "x".repeat(129)]) {
      const reply = await call(on, "POST", "/session/switch-org", { body: { grant_token: source, ...(target === undefined ? {} : { target_tenant_id: target }) } });
      expect([reply.status, reply.body["reason"]], String(target)).toEqual([400, "target_tenant_id"]);
    }
    const bad = await switchTo(on, "grt_finnes_ikke", T_B);
    expect([bad.status, bad.body["error"], bad.body["reason"]]).toEqual([403, "identity_denied", "grant_not_found"]);
  });

  it("avslag er klientsikre: ukjent, fremmed, suspendert og samme tenant gir ALLE `switch_denied` (ingen orakel); ingenting skrives i måltenanten", async () => {
    const source = tokenOf(await authorize(on, T_A, D_A));
    const before = (await adminPool.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = ANY($1)", [[T_F, T_S]])).rows[0].n;
    for (const target of ["tenant-finnes-ikke", T_F, T_S, T_A]) {
      const reply = await switchTo(on, source, target);
      expect(reply.status, target).toBe(403);
      expect(reply.body["error"], target).toBe("switch_denied");
      expect(Object.keys(reply.body).sort(), target).toEqual(["error", "request_id"]);
    }
    expect((await adminPool.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = ANY($1)", [[T_F, T_S]])).rows[0].n).toBe(before);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = ANY($1)", [[T_F]])).rows[0].n).toBe(0);
    const denied = await adminPool.query("SELECT reason FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied' ORDER BY audit_id DESC LIMIT 4", [T_A]);
    expect(denied.rows.map((r) => r.reason).sort()).toEqual(["same_tenant", "target_membership_missing", "target_membership_missing", "target_membership_unusable"]);
  });

  it("step-up: en ekstern organisasjon krever signert økt (`step_up_required` uten hvorfor); en `active` økt kommer til eierens egen organisasjon men ikke til den eksterne", async () => {
    const active = await activeGrant(on);
    const own = await switchTo(on, active, T_B);
    expect(own.status).toBe(200);
    expect((own.body["grant"] as { auth_strength: string }).auth_strength).toBe("active");
    const ext = await switchTo(on, active, T_X);
    expect([ext.status, ext.body["error"]]).toEqual([403, "step_up_required"]);
    expect(Object.keys(ext.body).sort()).toEqual(["error", "request_id"]);
    const signed = tokenOf(await authorize(on, T_A, D_A));
    expect((await switchTo(on, signed, T_X)).status).toBe(200);
  });

  it("replay etter endret medlemskap: grantet gir `identity_denied` med den GROVE grunnen `reauthorization_required` (aldri medlemskap/epoke/organisasjon); switch fra det gamle grantet likeså", async () => {
    const source = tokenOf(await authorize(on, T_A, D_A));
    const toB = tokenOf(await switchTo(on, source, T_B));
    expect((await query(on, source)).status).toBe(200);
    await adminPool.query("UPDATE person_tenants SET org_roles = ARRAY['viewer_auditor'] WHERE person_id = $1 AND tenant_id = $2", [PERSON, T_A]);
    for (const reply of [await query(on, source), await switchTo(on, source, T_B)]) {
      expect([reply.status, reply.body["error"], reply.body["reason"]]).toEqual([403, "identity_denied", "reauthorization_required"]);
      expect(JSON.stringify(reply.body)).not.toMatch(/member|epoch|org_|policy|suspend|revok|archiv/i);
    }
    // B er en annen tenant med egen epoke: det avledede grantet gjelder fortsatt
    expect((await query(on, toB)).status).toBe(200);
    // org -> archived: grant_org_not_active internt, samme grove svar utad
    await adminPool.query("DELETE FROM organizations WHERE tenant_id = $1", [T_B]);
    await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ('org-b', $1, 'B', 'owner_controlled', 'archived')", [T_B]);
    const archived = await query(on, toB);
    expect([archived.status, archived.body["reason"]]).toEqual([403, "reauthorization_required"]);
    await adminPool.query("DELETE FROM organizations WHERE tenant_id = $1", [T_B]);
    await adminPool.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('org-b', $1, 'B', 'owner_controlled')", [T_B]);
    await adminPool.query("UPDATE person_tenants SET org_roles = '{}' WHERE person_id = $1 AND tenant_id = $2", [PERSON, T_A]);
  });

  it("rate-limit: `/session/switch-org` er i den strenge per-IP-grensen med flagget PÅ (429 etter grensen)", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await switchTo(limited, "grt_x", T_B)).status);
    expect(statuses.slice(0, 3).every((s) => s === 403)).toBe(true);
    expect(statuses.slice(3)).toContain(429);
  });

  it("rate-limit: `/me/memberships` (én kort transaksjon pr tenant) er også i den strenge per-IP-grensen med flagget PÅ, uavhengig av switch-ruten", async () => {
    const strict = await startHarness({ orgSessions: true, authLimit: 3 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await call(strict, "GET", "/me/memberships")).status);
      expect(statuses.slice(0, 3).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(3)).toContain(429);
    } finally {
      await new Promise<void>((resolve) => strict.server.close(() => resolve()));
    }
  });
});

describe("B2: IdP-degradert regel ved utstedelse (HF3 §14.2)", () => {
  it("under en degradert IdP utstedes ingen nye signed-sesjoner: `/session/authorize` og `/voice/session/authorize` gir 403 `idp_degraded` (strengt kontraktsform), og ingenting skrives", async () => {
    const before = (await adminPool.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [T_A])).rows[0].n;
    for (const path of ["/session/authorize", "/voice/session/authorize"]) {
      const reply = await authorize(degraded, T_A, D_A, path);
      expect([reply.status, reply.body], path).toEqual([403, { ok: false, reason: "idp_degraded" }]);
    }
    expect((await adminPool.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [T_A])).rows[0].n).toBe(before);
    const rows = await adminPool.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'identity.denied' AND reason = 'idp_degraded' ORDER BY audit_id DESC LIMIT 2", [T_A]);
    expect(rows.rowCount).toBe(2);
    expect(rows.rows[0].payload).toMatchObject({ detail: "idp_degraded_new_high_risk_session", idp_state: "degraded_long" });
  });

  it("friske IdP: samme forespørsel lykkes (kontroll)", async () => {
    expect((await authorize(on, T_A, D_A)).status).toBe(200);
    expect((await authorize(on, T_A, D_A, "/voice/session/authorize")).status).toBe(200);
  });
});

describe("C: GET /me/memberships", () => {
  it("lister kun brukbare medlemskap med klientsikre felt; Bearer-header; ingen spørringsparametere; andre headere er uten virkning", async () => {
    const token = tokenOf(await authorize(on, T_A, D_A));
    const reply = await call(on, "GET", "/me/memberships", { headers: { authorization: `Bearer ${token}`, "x-tenant-id": T_F } });
    expect(reply.status).toBe(200);
    const data = reply.body["data"] as { memberships: Array<Record<string, unknown>> };
    const ids = data.memberships.map((m) => m["tenant_id"]);
    expect(ids).toEqual([T_A, T_B, T_X]); // T_S er suspendert, T_F tilhører en annen person
    for (const m of data.memberships) expect(Object.keys(m).sort()).toEqual(["current", "display_name", "org_state", "relation", "requires_step_up", "roles", "tenant_id"]);
    expect(data.memberships.find((m) => m["tenant_id"] === T_A)).toMatchObject({ current: true, relation: "owner_controlled", requires_step_up: false });
    expect(data.memberships.find((m) => m["tenant_id"] === T_X)).toMatchObject({ current: false, relation: "external", requires_step_up: true });
    expect(JSON.stringify(reply.body)).not.toMatch(new RegExp(`${PERSON}|${STRANGER}|${T_F}|${T_S}|epoch|limits|registration`));
  });

  it("uten eller med feil Authorization: 401 grant_required; ukjent token: 403 identity_denied; token i URL eller spørringsparametere: 400", async () => {
    const token = tokenOf(await authorize(on, T_A, D_A));
    expect((await call(on, "GET", "/me/memberships")).status).toBe(401);
    for (const header of [token, `Basic ${token}`, `Bearer`, `Bearer  ${token}`, `bearer ${token}`, `Bearer ${token}, Bearer ${token}`]) {
      expect((await call(on, "GET", "/me/memberships", { headers: { authorization: header } })).status, header.slice(0, 12)).toBe(401);
    }
    const unknown = await call(on, "GET", "/me/memberships", { headers: { authorization: "Bearer grt_finnes_ikke" } });
    expect([unknown.status, unknown.body["reason"]]).toEqual([403, "grant_not_found"]);
    const viaQuery = await call(on, "GET", `/me/memberships?grant_token=${token}`, { headers: { authorization: `Bearer ${token}` } });
    expect([viaQuery.status, viaQuery.body["reason"]]).toEqual([400, "unknown_field"]);
    const viaTenant = await call(on, "GET", `/me/memberships?tenant_id=${T_B}`, { headers: { authorization: `Bearer ${token}` } });
    expect([viaTenant.status, viaTenant.body["error"]]).toEqual([400, "identity_field_forbidden"]);
    // andre metoder er ikke ruten
    expect((await call(on, "POST", "/me/memberships", { body: { grant_token: token } })).status).toBe(404);
  });

  it("et revokert medlemskap forsvinner fra listen umiddelbart (og et suspendert vises ikke): listen leser alltid Jarvis-DB, aldri en IdP-påstand", async () => {
    const token = tokenOf(await authorize(on, T_A, D_A));
    await adminPool.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [PERSON, T_X]);
    const reply = await call(on, "GET", "/me/memberships", { headers: { authorization: `Bearer ${token}` } });
    expect((reply.body["data"] as { memberships: Array<{ tenant_id: string }> }).memberships.map((m) => m.tenant_id)).toEqual([T_A, T_B]);
    await adminPool.query("UPDATE person_tenants SET status = 'active', status_reason = NULL WHERE person_id = $1 AND tenant_id = $2", [PERSON, T_X]);
  });
});

describe("D: K6 - en jobb kan ikke startes under en annen tenant enn grantets", () => {
  const contract = (tenant: string, taskId: string) => ({
    task_id: taskId, owner_person_id: PERSON, tenant_id: tenant, goal: "mål", acceptance_criteria: ["ok"], input: { data: {}, trust_level: "trusted", provenance: "test" },
    allowed_tools: [], allowed_memory_spaces: ["business"], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
  });

  it("med grantet for B avvises en kontrakt for A (`tenant_mismatch`) og omvendt; ingen jobb opprettes i noen av tenantene", async () => {
    const source = tokenOf(await authorize(on, T_A, D_A));
    const toB = tokenOf(await switchTo(on, source, T_B));
    const before = (await adminPool.query("SELECT count(*)::int AS n FROM tasks WHERE tenant_id = ANY($1)", [[T_A, T_B]])).rows[0].n;
    const forA = await call(on, "POST", "/tasks/submit", { body: { grant_token: toB, contract: contract(T_A, "task-mc3r-1") } });
    expect([forA.status, forA.body["error"], forA.body["reason"]]).toEqual([400, "task_rejected", "tenant_mismatch"]);
    const forB = await call(on, "POST", "/tasks/submit", { body: { grant_token: source, contract: contract(T_B, "task-mc3r-2") } });
    expect([forB.status, forB.body["reason"]]).toEqual([400, "tenant_mismatch"]);
    expect((await adminPool.query("SELECT count(*)::int AS n FROM tasks WHERE tenant_id = ANY($1)", [[T_A, T_B]])).rows[0].n).toBe(before);
  });
});
