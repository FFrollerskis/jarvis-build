import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deviceKeyDigestFromPem, signDeviceProof, type DeviceKind, type DeviceKindSource, type EnrollableDeviceKind } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceEnrollmentService, DeviceService, IdentityService, MessageStore, SessionGrantService, SessionService,
  createEnrollmentTicket, createPool, runMigrations, type ChannelBindingMode
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { OwnerControlsService, OwnerControlsTransport, ownerControlsToolDefinitions, revokeAllDevices } from "@jarvis/owner-controls";
import { InfraExecutionGate, InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type SecretProvider } from "@jarvis/tool-gateway";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-SECFIX20 (del B): enhetsinnrulling med bevis fra en eksisterende enhet (`device_proof`) og tilbakekalling.
 *  - Et bevis kan bare opprette en NY enhet når den godkjennende enhetens type har step-up-kanal og typekilden er verifisert (alle moduser).
 *  - Den godkjennende enheten registreres på den nye raden.
 *  - Tilbakekalling av en enhet tilbakekaller, transitivt og i samme transaksjon, enhetene den har godkjent (med grants); hver revideres og svaret lister dem.
 *  - En ny eierbillett på en slik enhet bryter lenken.
 * Ekte HTTP-server (`/devices/register`, `/session/authorize`), ekte Postgres og de kanoniske tilbakekallingstjenestene.
 */
const TENANT = "tenant-sf20b";
const OWNER = "person-sf20b-owner";
const authority = { owner_person_id: OWNER };
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let devices: DeviceService;
let grants: SessionGrantService;
let ownerControls: OwnerControlsService;

interface Server { baseUrl: string; server: ReturnType<typeof createApiServer> }
const servers = {} as Record<ChannelBindingMode, Server>;

const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
let sequence = 0;
const nextId = (prefix: string): string => `${prefix}-${++sequence}`;

async function startServer(mode: ChannelBindingMode): Promise<Server> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: app, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(app);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(app);
  const sessions = new SessionService(app);
  const authorityDeps = { pool: app, devices, sessions, identity, grants, channelBindingMode: mode };
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants,
    enrollment: new DeviceEnrollmentService({ pool: app, devices, grants, channelBindingMode: mode }),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    policy, worker,
    conversation: new ConversationEngine({ messages: new MessageStore(app), context: new ContextBuilder(app), gateway, tasks: new TaskService(app, queue, policy), worker, trace })
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf20b-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sf20b LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sf20b");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SF20B', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'SF20B Owner');
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${OWNER}', '${TENANT}', 'owner');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf20b', '${TENANT}', 'personal');`);
  app = createPool({ ...base, user: "jarvis_sf20b", password: "pw2" });
  app.on("error", () => undefined);
  devices = new DeviceService(app);
  grants = new SessionGrantService(app);
  const killSwitch = new KillSwitch(app, authority);
  ownerControls = new OwnerControlsService(killSwitch, new OwnerControls(killSwitch, app, authority), { pool: app, grants, devices, authority });
  servers.observe = await startServer("observe");
  servers.enforce = await startServer("enforce");
}, 240_000);

afterAll(async () => {
  for (const s of Object.values(servers)) await new Promise<void>((resolve) => s.server.close(() => resolve()));
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function post(s: Server, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${s.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** En enhet lagt inn direkte (server-side), med gitt type og typekilde. */
async function seed(deviceKind: DeviceKind, source: DeviceKindSource = deviceKind === "legacy_unknown" ? "unclassified" : "trusted_provisioning", id = nextId(`d-${deviceKind}`)): Promise<string> {
  const k = generateKeyPairSync("ed25519");
  keys.set(id, k);
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, $5, $6)",
    [id, TENANT, OWNER, pem(k), deviceKind, source]
  );
  return id;
}

/** «Legg til enhet fra denne»: `approver` signerer et bevis for den NYE nøkkelen til `target`. */
async function approve(approver: string, target: string, server: Server = servers.enforce): Promise<{ status: number; body: Record<string, unknown> }> {
  const k = generateKeyPairSync("ed25519");
  keys.set(target, k);
  const issued = await post(server, "/devices/challenge", { device_id: approver, purpose: "enroll" });
  const challenge = issued.body["challenge"] as string;
  const signer = keys.get(approver) as ReturnType<typeof generateKeyPairSync>;
  const signature = signDeviceProof(signer.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(pem(k)) });
  return post(server, "/devices/register", {
    tenant_id: TENANT, person_id: OWNER, device: { device_id: target, public_key_pem: pem(k) },
    enrollment: { kind: "device_proof", authorizing_device_id: approver, challenge, signature }
  });
}

/** Eierbillett (CLI-veien): ny nøkkel til `target`, valgfritt med type. */
async function ticketEnroll(target: string, kind?: EnrollableDeviceKind, server: Server = servers.enforce): Promise<{ status: number; body: Record<string, unknown> }> {
  const k = generateKeyPairSync("ed25519");
  keys.set(target, k);
  const ticket = await createEnrollmentTicket(admin, { tenant_id: TENANT, person_id: OWNER, device_id: target, ...(kind === undefined ? {} : { device_kind: kind }) });
  return post(server, "/devices/register", {
    tenant_id: TENANT, person_id: OWNER, device: { device_id: target, public_key_pem: pem(k) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket }
  });
}

interface DeviceRow { revoked: boolean; approved_by_device_id: string | null; device_kind: string; device_kind_source: string; revoked_reason: string | null }
async function row(deviceId: string): Promise<DeviceRow | undefined> {
  const res = await admin.query(
    "SELECT (revoked_at IS NOT NULL) AS revoked, approved_by_device_id, device_kind, device_kind_source, revoked_reason FROM devices WHERE device_id = $1",
    [deviceId]
  );
  return res.rows[0] as DeviceRow | undefined;
}

/** Ekte enhetssignert grant for enheten. */
async function grantFor(deviceId: string, channel: "web" | "watch" | "mobile" = "watch"): Promise<string> {
  const issued = await post(servers.enforce, "/devices/challenge", { device_id: deviceId, purpose: "session" });
  const challenge = issued.body["challenge"] as string;
  const k = keys.get(deviceId) as ReturnType<typeof generateKeyPairSync>;
  const res = await post(servers.enforce, "/session/authorize", {
    channel, person_id: OWNER, tenant_id: TENANT, device_id: deviceId, memory_space: "personal",
    device_proof: { challenge, signature: signDeviceProof(k.privateKey, { purpose: "session", challenge }) }
  });
  expect(res.status, `${deviceId}/${channel}: ${JSON.stringify(res.body)}`).toBe(200);
  return (res.body["grant"] as { grant_token: string }).grant_token;
}
const grantAlive = async (token: string): Promise<boolean> => (await grants.verify(token)).ok === true;
const revoke = (deviceId: string) => ownerControls.revokeDevice(TENANT, deviceId, "lost", OWNER);
const auditOf = async (type: string, deviceId: string): Promise<Array<Record<string, unknown>>> =>
  (await admin.query("SELECT payload, reason, decision FROM audit_events WHERE type = $1 AND device_id = $2 ORDER BY audit_id", [type, deviceId])).rows as Array<Record<string, unknown>>;

const VERIFIED_STEP_UP: DeviceKind[] = ["iphone", "mac", "windows", "web_browser", "api_client"];
const NOT_ALLOWED: ReadonlyArray<readonly [DeviceKind, DeviceKindSource | undefined]> = [
  ["watch", undefined], ["voice_gateway", undefined], ["telegram_gateway", undefined], ["service", undefined], ["legacy_unknown", undefined],
  ["iphone", "legacy_label"], ["web_browser", "legacy_label"], ["mac", "legacy_label"], ["windows", "legacy_label"], ["api_client", "legacy_label"]
];

describe("B1: hvem kan godkjenne en ny enhet (ekte HTTP, begge moduser)", () => {
  it.each(["observe", "enforce"] as const)("%s: verifisert type med step-up-kanal kan godkjenne, og godkjenneren registreres på den nye raden", async (mode) => {
    for (const kind of VERIFIED_STEP_UP) {
      const approver = await seed(kind);
      const target = nextId(`new-${kind}`);
      const res = await approve(approver, target, servers[mode]);
      expect(res.status, `${kind}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(await row(target)).toMatchObject({ revoked: false, approved_by_device_id: approver, device_kind: "legacy_unknown", device_kind_source: "unclassified" });
    }
  });

  it.each(["observe", "enforce"] as const)("%s: uten step-up-kanal eller uten verifisert typekilde: 403, ingen rad, ingen lagret nøkkel, revidert", async (mode) => {
    for (const [kind, source] of NOT_ALLOWED) {
      const approver = await seed(kind, source);
      const target = nextId("refused");
      const before = (await auditOf("device.enrollment_denied", target)).length;
      const res = await approve(approver, target, servers[mode]);
      expect(res.status, `${kind}/${source ?? "default"}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body).toEqual({ ok: false, reason: "authorizing_device_kind_not_allowed" });
      expect(await row(target), `${kind}/${source ?? "default"}`).toBeUndefined();
      expect((await auditOf("device.enrollment_denied", target)).length).toBe(before + 1);
    }
  });

  it("en EKSISTERENDE rad kan fortsatt ikke re-nøkles med et bevis, uansett godkjenner (kun eierbillett)", async () => {
    // I `enforce` avviser den eldre regelen (en godkjenner uten step-up-kanal kan ikke vitne for en annen rad) med sin egen kode; ellers er det billettkravet.
    for (const [mode, kind, reason] of [
      ["observe", "iphone", "enrollment_ticket_required"], ["observe", "watch", "enrollment_ticket_required"],
      ["enforce", "iphone", "enrollment_ticket_required"], ["enforce", "watch", "authorizing_device_kind_not_allowed"]
    ] as const) {
      const approver = await seed(kind);
      const target = await seed("watch");
      const res = await approve(approver, target, servers[mode]);
      expect(res.status, `${mode}/${kind}`).toBe(403);
      expect(res.body).toEqual({ ok: false, reason });
      expect((await row(target))?.approved_by_device_id).toBeNull();
    }
  });

  it("billett-innrulling er uendret for alle typer og har ingen godkjenner", async () => {
    for (const kind of ["iphone", "mac", "windows", "web_browser", "watch", "voice_gateway", "telegram_gateway", "api_client", "service", undefined] as const) {
      const target = nextId("ticket");
      const res = await ticketEnroll(target, kind);
      expect(res.status, `${kind}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(await row(target)).toMatchObject({ approved_by_device_id: null, revoked: false });
    }
  });
});

describe("B3: tilbakekalling følger godkjenningen (ekte HTTP + eierens tilbakekallingstjeneste)", () => {
  it("telefon -> klokke virker; tilbakekalles telefonen, tilbakekalles klokken med grants, nøkkel og revisjon, og svaret viser den", async () => {
    const phone = await seed("iphone");
    const other = await seed("mac");
    const watch = nextId("watch");
    expect((await approve(phone, watch)).status).toBe(200);
    const watchGrant = await grantFor(watch, "watch");
    const phoneGrant = await grantFor(phone, "mobile");
    const otherGrant = await grantFor(other, "web").catch(() => undefined);
    expect(await grantAlive(watchGrant)).toBe(true);

    const result = await revoke(phone);
    expect(result).toEqual({ tenant_id: TENANT, device_id: phone, revoked_grants: 1, also_revoked_device_ids: [watch] });
    expect(await row(watch)).toMatchObject({ revoked: true, revoked_reason: "approver_revoked" });
    expect(await grantAlive(watchGrant)).toBe(false);
    expect(await grantAlive(phoneGrant)).toBe(false);
    expect((await row(other))?.revoked).toBe(false);
    expect(otherGrant === undefined || (await grantAlive(otherGrant))).toBe(true);
    // Nøkkelen kan aldri rulles inn igjen (heller ikke under en ny id), verken på klokken eller en annen rad.
    const ledger = await admin.query("SELECT count(*)::int AS n FROM revoked_device_keys WHERE tenant_id = $1 AND device_id = $2", [TENANT, watch]);
    expect(ledger.rows[0].n).toBeGreaterThan(0);
    const events = await auditOf("device.revoked_via_approver", watch);
    expect(events).toHaveLength(1);
    expect(events[0]?.["payload"]).toMatchObject({ approved_by_device_id: phone, revoked_device_id: phone, revoked_grants: 1 });
    expect((await auditOf("owner_controls.device_revoked", phone))[0]?.["payload"]).toMatchObject({ also_revoked_device_ids: [watch] });
  });

  it("uten godkjente enheter er svaret uendret (ingen ekstra felt)", async () => {
    const lone = await seed("iphone");
    expect(await revoke(lone)).toEqual({ tenant_id: TENANT, device_id: lone, revoked_grants: 0 });
  });

  it("retningen er én vei: tilbakekalles den godkjente, røres ikke godkjenneren", async () => {
    const phone = await seed("iphone");
    const watch = nextId("watch");
    expect((await approve(phone, watch)).status).toBe(200);
    const result = await revoke(watch);
    expect(result).toEqual({ tenant_id: TENANT, device_id: watch, revoked_grants: 0 });
    expect((await row(phone))?.revoked).toBe(false);
  });

  it("kjede i flere ledd (A godkjente B, B godkjente C): alle etterkommere tilbakekalles og listes", async () => {
    const a = await seed("iphone");
    const b = nextId("b");
    const c = nextId("c");
    expect((await approve(a, b)).status).toBe(200);
    // Kun en eierhandling (her: server-side klargjøring) kan gi B en type som kan godkjenne uten å bryte lenken til A.
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.device_kind_change', 'on', true)");
      await client.query("UPDATE devices SET device_kind = 'mac', device_kind_source = 'trusted_provisioning' WHERE device_id = $1", [b]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await approve(b, c)).status).toBe(200);
    const bGrant = await grantFor(b, "watch").catch(() => undefined);
    const cGrant = await grantFor(c, "watch");
    const result = await revoke(a);
    expect([...(result.also_revoked_device_ids ?? [])].sort()).toEqual([b, c].sort());
    expect((await row(b))?.revoked).toBe(true);
    expect((await row(c))?.revoked).toBe(true);
    expect(await grantAlive(cGrant)).toBe(false);
    if (bGrant !== undefined) expect(await grantAlive(bGrant)).toBe(false);
    expect((await auditOf("device.revoked_via_approver", c))[0]?.["payload"]).toMatchObject({ approved_by_device_id: b, revoked_device_id: a });
  });

  it("ny eierbillett på en godkjent enhet bryter lenken: den overlever tilbakekalling av den som godkjente den første gang", async () => {
    const phone = await seed("iphone");
    const watch = nextId("watch");
    expect((await approve(phone, watch)).status).toBe(200);
    expect((await ticketEnroll(watch, "watch")).status).toBe(200);
    expect((await row(watch))?.approved_by_device_id).toBeNull();
    const grant = await grantFor(watch, "watch");
    const result = await revoke(phone);
    expect(result).toEqual({ tenant_id: TENANT, device_id: phone, revoked_grants: 0 });
    expect((await row(watch))?.revoked).toBe(false);
    expect(await grantAlive(grant)).toBe(true);
  });

  it("en etterkommer som alt er tilbakekalt, tas ikke en gang til: ikke listet, ingen ny revisjonsrad", async () => {
    const phone = await seed("iphone");
    const watch = nextId("watch");
    expect((await approve(phone, watch)).status).toBe(200);
    expect((await revoke(watch)).device_id).toBe(watch);
    const result = await revoke(phone);
    expect(result).toEqual({ tenant_id: TENANT, device_id: phone, revoked_grants: 0 });
    expect(await auditOf("device.revoked_via_approver", watch)).toEqual([]);
    expect((await row(watch))?.revoked_reason).toBe("lost");
  });

  it("er rotenheten alt tilbakekalt, tar et nytt tilbakekall likevel med seg levende etterkommere", async () => {
    const phone = await seed("iphone");
    const watch = nextId("watch");
    expect((await approve(phone, watch)).status).toBe(200);
    await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL, revoked_reason = 'external' WHERE device_id = $1", [phone]);
    const result = await revoke(phone);
    expect(result.also_revoked_device_ids).toEqual([watch]);
    expect((await row(watch))?.revoked).toBe(true);
  });

  it("«logg ut alle enheter»: etterkommerne telles med (nøkler og grants) og ingenting overlever", async () => {
    await admin.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL WHERE tenant_id = $1 AND revoked_at IS NULL", [TENANT]);
    await admin.query("UPDATE session_grants SET revoked_at = now() WHERE tenant_id = $1 AND revoked_at IS NULL", [TENANT]);
    const phone = await seed("iphone", "trusted_provisioning", nextId("a-phone"));
    const watch = nextId("b-watch");
    expect((await approve(phone, watch)).status).toBe(200);
    await grantFor(watch, "watch");
    await grantFor(phone, "mobile");
    const result = await revokeAllDevices({ pool: app, grants, devices, authority }, { tenant_id: TENANT, scope: "person", person_id: OWNER, reason: "lost", actor_person_id: OWNER });
    expect(result.totals).toMatchObject({ devices_revoked: 2, grants_revoked: 2 });
    expect((await row(watch))?.revoked).toBe(true);
    expect((await row(phone))?.revoked).toBe(true);
  });
});

describe("verktøykjeden bak /executive/mutate (executive -> owner_controls) bærer listen til dashbord, chat og tale", () => {
  it("result.data.also_revoked_device_ids kommer uendret gjennom begge gatewaylagene", async () => {
    const phone = await seed("iphone");
    const watch = nextId("watch");
    expect((await approve(phone, watch)).status).toBe(200);
    const policy = new PolicyGateway({
      devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), infraGate: new InfraExecutionGate(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT] }
    });
    const secrets: SecretProvider = { name: "fake", get: async () => "fake" };
    const toolGateway = new ToolGateway(app, policy, secrets);
    for (const tool of ownerControlsToolDefinitions(new OwnerControlsTransport(ownerControls, toolGateway))) toolGateway.register(tool);
    for (const tool of executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(toolGateway)))) toolGateway.register(tool);
    const identity = new IdentityService(app).buildContext({
      person_id: OWNER, tenant_id: TENANT, memory_space: "personal", session_id: "sess-sf20b-chain", device_id: phone, channel: "web", auth_strength: "signed"
    });
    const result = await toolGateway.execute({ identity, tool_id: "executive", action: "revoke_device", parameters: { device_id: phone, reason: "lost" } });
    expect(result).toMatchObject({ ok: true, data: { device_id: phone, also_revoked_device_ids: [watch] } });
    expect(await row(watch)).toMatchObject({ revoked: true });
  });
});

describe("databasevakten for godkjenner-lenken (også mot rå SQL)", () => {
  it("lenken peker aldri til en annen persons enhet, til seg selv eller til en ukjent enhet", async () => {
    await admin.query(`INSERT INTO people (person_id, display_name) VALUES ('person-sf20b-annen', 'SF20B Annen') ON CONFLICT DO NOTHING`);
    await admin.query(`INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-sf20b-annen', '${TENANT}') ON CONFLICT DO NOTHING`);
    const mine = await seed("iphone");
    const theirs = nextId("theirs");
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, 'person-sf20b-annen', 'x')", [theirs, TENANT]);
    const link = (device: string, approver: string) => admin.query("UPDATE devices SET approved_by_device_id = $2 WHERE device_id = $1", [device, approver]);
    await expect(link(mine, theirs)).rejects.toThrow(/device_approver_not_same_person/);
    await expect(admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, approved_by_device_id) VALUES ($1, $2, $3, 'x', $4)", [nextId("cross"), TENANT, OWNER, theirs])).rejects.toThrow(/device_approver_not_same_person/);
    await expect(link(mine, mine)).rejects.toThrow(/devices_approver_not_self_ck/);
    await expect(link(mine, "finnes-ikke")).rejects.toThrow(/device_approver_not_same_person|devices_approver_fk/);
    expect((await row(mine))?.approved_by_device_id).toBeNull();
  });
});

describe("B3 under samtidighet: tilbakekall mot en pågående innrulling gir aldri en levende, godkjent enhet", () => {
  async function waiters(): Promise<number> {
    return (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")).rows[0].n as number;
  }
  async function waitFor(n: number): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      if ((await waiters()) >= n) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("lock_waiters_never_appeared");
  }
  /** Holder radlåsen til godkjenneren til begge operasjonene står i kø (i `first`-rekkefølgen), og slipper så. */
  async function raced(first: "enroll" | "revoke"): Promise<{ enroll: { status: number }; live: boolean }> {
    const phone = await seed("iphone");
    const watch = nextId("race");
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM devices WHERE device_id = $1 FOR UPDATE", [phone]);
      let enroll: Promise<{ status: number; body: Record<string, unknown> }>;
      let revoking: Promise<unknown>;
      if (first === "enroll") {
        enroll = approve(phone, watch);
        await waitFor(1);
        revoking = revoke(phone);
        await waitFor(2);
      } else {
        revoking = revoke(phone);
        await waitFor(1);
        enroll = approve(phone, watch);
        await waitFor(2);
      }
      await holder.query("COMMIT");
      const [enrolled] = await Promise.all([enroll, revoking]);
      const target = await row(watch);
      return { enroll: enrolled, live: target !== undefined && !target.revoked };
    } finally {
      holder.release();
    }
  }

  it("innrullingen kommer først: enheten opprettes, men tilbakekallingen ser og tilbakekaller den", async () => {
    const outcome = await raced("enroll");
    expect(outcome.enroll.status).toBe(200);
    expect(outcome.live).toBe(false);
  });

  it("tilbakekallingen kommer først: innrullingen avvises", async () => {
    const outcome = await raced("revoke");
    expect(outcome.enroll.status).toBe(403);
    expect(outcome.live).toBe(false);
  });
});

describe("kildevakt: enhetsrader tilbakekalles ett sted", () => {
  it("bare DeviceService skriver `revoked_at` på `devices` (alle tilbakekallingsveier går gjennom den, så kaskaden gjelder alle)", async () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
    const hits: string[] = [];
    for (const group of ["apps", "modules", "packages"]) {
      for (const pkg of await readdir(join(root, group))) {
        const src = join(root, group, pkg, "src");
        const files = await readdir(src, { recursive: true }).catch(() => [] as string[]);
        for (const file of files) {
          if (!file.endsWith(".ts")) continue;
          if (/UPDATE\s+devices\s+SET[^`"';]*\brevoked_at\b/i.test(await readFile(join(src, file), "utf8"))) hits.push(`${group}/${pkg}/src/${file}`);
        }
      }
    }
    expect(hits).toEqual(["modules/core/src/services/device-service.ts"]);
  });
});
