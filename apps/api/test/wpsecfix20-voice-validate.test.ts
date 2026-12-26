import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceService, IdentityService, MessageStore, SessionGrantService, SessionService, VoiceSessionAuthority, createPool, runMigrations, withTenantTransaction
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer, type ApiRateLimits } from "../src/server.ts";

/**
 * WP-SECFIX20 (del C): `POST /voice/session/validate` (Voice Gateway spør om et talegrant fortsatt gjelder) mot EKTE `createApiServer()` og EKTE Postgres. Ren lesing: ingen ny sesjon, intet grant,
 * ingen «ALLOW»-revisjon, ingen «sist brukt», egen rategrense.
 */
const TENANT = "tenant-sf20c";
const PERSON = "person-sf20c";
const OTHER = "person-sf20c-other";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let devices: DeviceService;
let grants: SessionGrantService;
const servers: Array<ReturnType<typeof createApiServer>> = [];
let baseUrl = "";
const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

async function addDevice(deviceId: string, person = PERSON): Promise<void> {
  const k = generateKeyPairSync("ed25519");
  keys.set(deviceId, k);
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
    [deviceId, TENANT, person, pem(k)]
  );
}

async function startServer(rateLimits: Partial<ApiRateLimits>): Promise<string> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: app, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(app);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(app);
  const sessions = new SessionService(app);
  const authorityDeps = { pool: app, devices, sessions, identity, grants };
  const server = createApiServer({
    rateLimits,
    identity, sessions, devices, grants,
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    policy, worker,
    conversation: new ConversationEngine({ messages: new MessageStore(app), context: new ContextBuilder(app), gateway, tasks: new TaskService(app, queue, policy), worker, trace })
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf20c-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sf20c LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_sf20c");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SF20C', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'SF20C Person'), ('${OTHER}', 'SF20C Other');
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}', '${TENANT}', 'owner'), ('${OTHER}', '${TENANT}', 'member');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf20c', '${TENANT}', 'personal');`);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf20c", password: "pw2" });
  devices = new DeviceService(app);
  grants = new SessionGrantService(app);
  for (const id of ["c-ok", "c-revoke", "c-grant", "c-web"]) await addDevice(id);
  await addDevice("c-member", OTHER);
  baseUrl = await startServer({ perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 });
}, 240_000);

afterAll(async () => {
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Et talegrant fra den ekte ruten (`/voice/session/authorize`), eller et nettgrant (`/session/authorize`). */
async function grantFrom(deviceId: string, person = PERSON, channel: "voice" | "web" = "voice"): Promise<{ token: string; expiresAtMs: number }> {
  const purpose = channel === "voice" ? "voice_session" : "session";
  const issued = await post(baseUrl, "/devices/challenge", { device_id: deviceId, purpose });
  const challenge = issued.body["challenge"] as string;
  const signature = signDeviceProof((keys.get(deviceId) as ReturnType<typeof generateKeyPairSync>).privateKey, { purpose, challenge });
  const evidence = { person_id: person, tenant_id: TENANT, device_id: deviceId, memory_space: "personal", device_proof: { challenge, signature } };
  const result = channel === "voice"
    ? await post(baseUrl, "/voice/session/authorize", evidence)
    : await post(baseUrl, "/session/authorize", { channel, ...evidence });
  if (result.status !== 200) throw new Error(`authorize_failed:${result.status}:${JSON.stringify(result.body)}`);
  const grant = result.body["grant"] as { grant_token: string; expires_at_ms: number };
  return { token: grant.grant_token, expiresAtMs: grant.expires_at_ms };
}

const validate = (token: string, url = baseUrl) => post(url, "/voice/session/validate", { grant_token: token });
const audits = async (deviceId: string, type: string): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE device_id = $1 AND type = $2", [deviceId, type])).rows[0].n as number;
const grantRows = async (deviceId: string): Promise<Array<{ last_seen_at: unknown; revoked_at: unknown }>> =>
  (await admin.query("SELECT last_seen_at, revoked_at FROM session_grants WHERE device_id = $1", [deviceId])).rows;
const sessionRows = async (): Promise<unknown[]> => (await admin.query("SELECT session_id, last_active_at, last_device_id, status FROM sessions WHERE tenant_id = $1 ORDER BY session_id", [TENANT])).rows;

describe("POST /voice/session/validate", () => {
  it("et gyldig talegrant bekreftes med utløpet, og er en ren lesing (ingen revisjon av «ALLOW», ingen sesjons- eller grantskriving)", async () => {
    const grant = await grantFrom("c-ok");
    const before = { resolved: await audits("c-ok", "identity.resolved"), issued: await audits("c-ok", "session_grant.issued"), rows: await grantRows("c-ok"), sessions: await sessionRows() };
    for (let i = 0; i < 5; i += 1) {
      const r = await validate(grant.token);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, expires_at_ms: grant.expiresAtMs });
    }
    expect(await audits("c-ok", "identity.resolved")).toBe(before.resolved);
    expect(await audits("c-ok", "session_grant.issued")).toBe(before.issued);
    expect(await audits("c-ok", "session_grant.denied")).toBe(0);
    expect(await grantRows("c-ok")).toEqual(before.rows);
    expect(await sessionRows()).toEqual(before.sessions);
  });

  it("tilbakekalt enhet nektes straks (og avslaget revideres); en annen enhets grant påvirkes ikke", async () => {
    const revoked = await grantFrom("c-revoke");
    const other = await grantFrom("c-ok");
    expect((await validate(revoked.token)).status).toBe(200);
    await withTenantTransaction(app, TENANT, (client) => devices.revokeDeviceWithDependentsOn(client, { tenant_id: TENANT, device_id: "c-revoke" }, "test"));
    const r = await validate(revoked.token);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ ok: false, reason: "device_authority_revoked" });
    expect(await audits("c-revoke", "session_grant.denied")).toBe(1);
    expect((await validate(other.token)).status).toBe(200);
  });

  it("tilbakekalt grant nektes", async () => {
    const grant = await grantFrom("c-grant");
    expect((await validate(grant.token)).status).toBe(200);
    await withTenantTransaction(app, TENANT, (client) => grants.revokeForDeviceOn(client, TENANT, "c-grant"));
    expect((await validate(grant.token)).body).toEqual({ ok: false, reason: "grant_revoked" });
  });

  it("et utløpt grant nektes", async () => {
    const grant = await grantFrom("c-web");
    await admin.query("UPDATE session_grants SET expires_at = now() - interval '1 second', issued_at = now() - interval '1 hour' WHERE device_id = 'c-web'");
    expect((await validate(grant.token)).body).toEqual({ ok: false, reason: "grant_expired" });
  });

  it("medlemskapet fjernet: nektes, selv om grantet ikke er rørt", async () => {
    const grant = await grantFrom("c-member", OTHER);
    expect((await validate(grant.token)).status).toBe(200);
    await admin.query("DELETE FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [OTHER, TENANT]);
    const r = await validate(grant.token);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ ok: false, reason: "unknown_membership" });
  });

  it("et grant som ikke er et talegrant bekreftes aldri", async () => {
    const web = await grantFrom("c-ok", PERSON, "web");
    const r = await validate(web.token);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ ok: false, reason: "channel_not_voice" });
  });

  it("ukjent, manglende og ugyldig input: 403/401/400, aldri 200", async () => {
    const unknown = await validate(["grt", "ukjent", "x"].join("."));
    expect([unknown.status, unknown.body["ok"]]).toEqual([403, false]);
    for (const body of [{}, { grant_token: "" }, { grant_token: 7 }, "[1]", "ikke json", "\"x\""]) {
      const r = await post(baseUrl, "/voice/session/validate", body);
      expect([r.status, r.body["error"]], JSON.stringify(body)).toEqual([401, "grant_required"]);
    }
    const extra = await post(baseUrl, "/voice/session/validate", { grant_token: "x", ekstra: "y" });
    expect([extra.status, extra.body["error"], extra.body["reason"]]).toEqual([400, "malformed_request", "unknown_field"]);
    expect((await fetch(`${baseUrl}/voice/session/validate`)).status).toBe(404);
  });

  it("identitetsfelt i kroppen avvises som på de andre grant-rutene (samme kode), før form- og grant-kontrollen", async () => {
    const grant = await grantFrom("c-ok");
    for (const field of ["tenant_id", "person_id", "device_id", "session_id", "memory_space"]) {
      for (const body of [{ grant_token: grant.token, [field]: "annen" }, { [field]: "annen" }, { grant_token: "x", [field]: "annen", ekstra: 1 }]) {
        const r = await post(baseUrl, "/voice/session/validate", body);
        expect([r.status, r.body["error"], r.body["field"]], JSON.stringify(body)).toEqual([400, "identity_field_forbidden", field]);
      }
    }
    expect((await validate(grant.token)).status).toBe(200);
  });

  it("egen rategrense: revalideringen spiser ikke av den generelle bøtta, og sultes ikke av den", async () => {
    const limited = await startServer({ perIpPerMinute: 8, authPerIpPerMinute: 1_000, perDevicePerMinute: 1_000, voiceValidatePerIpPerMinute: 12 });
    for (let i = 0; i < 12; i += 1) expect((await validate("x", limited)).status, `validate ${i}`).toBe(403);
    expect((await validate("x", limited)).status).toBe(429);
    for (let i = 0; i < 8; i += 1) expect((await post(limited, "/devices/challenge", {})).status, `generell ${i}`).toBe(400);
    expect((await post(limited, "/devices/challenge", {})).status).toBe(429);
    expect((await validate("x", limited)).status).toBe(429); // validate-bøtta er brukt opp uavhengig av den generelle
    const second = await startServer({ perIpPerMinute: 3, authPerIpPerMinute: 1_000, perDevicePerMinute: 1_000, voiceValidatePerIpPerMinute: 5 });
    for (let i = 0; i < 3; i += 1) await post(second, "/devices/challenge", {});
    expect((await post(second, "/devices/challenge", {})).status).toBe(429);
    for (let i = 0; i < 5; i += 1) expect((await validate("x", second)).status, `etter generell ${i}`).toBe(403);
  });
});
