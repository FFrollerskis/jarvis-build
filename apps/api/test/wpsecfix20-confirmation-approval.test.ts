import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type Channel, type DeviceKind } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ConfirmationStore, ContextBuilder, DeviceService, IdentityService, MessageStore, SessionGrantService, SessionService, VoiceSessionAuthority,
  createPool, fingerprintPem, runMigrations, withTenantTransaction
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX20 (del A): GODKJENNING via `POST /confirmations` krever eierens step-up (enhetssignert økt fra en eier-flate: web, desktop, api eller mobil) for ETHVERT verktøy, også når verktøyet selv ikke krever step-up, og FØR
 * bekreftelsen forbrukes. Avslag (`reject`) og `list` er uendret og tillatt fra alle kanaler. Ekte HTTP-server, ekte Postgres, ekte enhetssignerte grant og ekte ConfirmationStore; verktøy-gatewayen er en teller.
 */
const TENANT = "tenant-sf20a";
const PERSON = "person-sf20a";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let grants: SessionGrantService;
let confirmations: ConfirmationStore;

interface Server { baseUrl: string; server: ReturnType<typeof createApiServer>; executed: Array<{ tool: string; channel: string }> }
let withExecutor: Server;
let withoutExecutor: Server;

const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

/** Enhetene (kun server-typer; `enforce` betyr at hver kanal må høre til typen, så kanalen i grantet er ekte). */
const DEVICES: ReadonlyArray<readonly [string, DeviceKind]> = [
  ["sf20-web", "web_browser"], ["sf20-mac", "mac"], ["sf20-phone", "iphone"], ["sf20-api", "api_client"], ["sf20-watch", "watch"],
  ["sf20-tg", "telegram_gateway"], ["sf20-svc", "service"], ["sf20-legacy", "legacy_unknown"]
];
/** kanal -> enhet. De fire første er eierens step-up-kanaler; resten er ikke det. */
const OWNER_CHANNELS: ReadonlyArray<readonly [Channel, string]> = [["web", "sf20-web"], ["desktop", "sf20-mac"], ["mobile", "sf20-phone"], ["api", "sf20-api"]];
const OTHER_CHANNELS: ReadonlyArray<readonly [Channel, string]> = [
  ["voice", "sf20-web"], ["watch", "sf20-watch"], ["telegram", "sf20-tg"], ["system", "sf20-svc"], ["slack", "sf20-legacy"], ["discord", "sf20-legacy"], ["twilio", "sf20-legacy"]
];
/** Verktøyene bekreftelsene gjelder: ett uten og ett med eget step-up-krav. */
const TOOLS = [
  { tool_id: "notes", action: "publish", step_up_required: false },
  { tool_id: "finance", action: "submit_payment_intent", step_up_required: true }
] as const;

function fakeExecutive(executed: Server["executed"]): NonNullable<ApiDeps["executive"]> {
  return {
    gateway: {
      get: (tool: string, action: string) => TOOLS.find((t) => t.tool_id === tool && t.action === action),
      execute: async (req: { tool_id: string; action: string; identity: { channel: string } }) => {
        executed.push({ tool: `${req.tool_id}.${req.action}`, channel: req.identity.channel });
        return { ok: true, data: {} };
      }
    } as never
  };
}

async function start(executive: boolean): Promise<Server> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: app, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(app);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(app);
  const sessions = new SessionService(app);
  const devices = new DeviceService(app);
  const authorityDeps = { pool: app, devices, sessions, identity, grants, channelBindingMode: "enforce" as const };
  const executed: Server["executed"] = [];
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants, confirmations,
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    ...(executive ? { executive: fakeExecutive(executed) } : {}),
    policy, worker,
    conversation: new ConversationEngine({ messages: new MessageStore(app), context: new ContextBuilder(app), gateway, tasks: new TaskService(app, queue, policy), worker, trace })
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, executed };
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf20a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sf20a LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sf20a");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SF20A', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'SF20A Person');
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}', '${TENANT}', 'owner');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf20a', '${TENANT}', 'personal');`);
  for (const [id, kind] of DEVICES) {
    const k = generateKeyPairSync("ed25519");
    keys.set(id, k);
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, $5, $6)",
      [id, TENANT, PERSON, pem(k), kind, kind === "legacy_unknown" ? "unclassified" : "trusted_provisioning"]
    );
  }
  app = createPool({ ...base, user: "jarvis_sf20a", password: "pw2" });
  grants = new SessionGrantService(app, { channelBindingMode: "enforce" });
  confirmations = new ConfirmationStore(app);
  withExecutor = await start(true);
  withoutExecutor = await start(false);
}, 240_000);

afterAll(async () => {
  for (const s of [withExecutor, withoutExecutor]) if (s) await new Promise<void>((resolve) => s.server.close(() => resolve()));
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function post(s: Server, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${s.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const tokens = new Map<string, string>();
/** Ekte enhetssignert grant for kanalen (cachet: hver autorisasjon skriver en sesjon, og testene trenger ikke flere). */
async function grantFor(channel: Channel, deviceId: string): Promise<string> {
  const cached = tokens.get(`${channel}|${deviceId}`);
  if (cached !== undefined) return cached;
  const path = channel === "voice" ? "/voice/session/authorize" : "/session/authorize";
  const purpose = channel === "voice" ? "voice_session" : "session";
  const issued = await post(withExecutor, "/devices/challenge", { device_id: deviceId, purpose });
  const challenge = issued.body["challenge"] as string;
  const k = keys.get(deviceId) as ReturnType<typeof generateKeyPairSync>;
  const evidence = { person_id: PERSON, tenant_id: TENANT, device_id: deviceId, memory_space: "personal", device_proof: { challenge, signature: signDeviceProof(k.privateKey, { purpose, challenge }) } };
  const res = await post(withExecutor, path, channel === "voice" ? evidence : { channel, ...evidence });
  expect(res.status, `${channel}/${deviceId}: ${JSON.stringify(res.body)}`).toBe(200);
  const grant = res.body["grant"] as { grant_token: string; channel?: string };
  tokens.set(`${channel}|${deviceId}`, grant.grant_token);
  return grant.grant_token;
}

let counter = 0;
/** En ny ventende bekreftelse (unike parametre, så ingen gjenbrukes). */
async function pending(tool: (typeof TOOLS)[number]): Promise<string> {
  counter += 1;
  const created = await confirmations.requestPending(
    { tool_id: tool.tool_id, action: tool.action, parameters: { n: counter } },
    { tenant_id: TENANT, person_id: PERSON, device_id: "sf20-web", session_id: "sf20-origin" },
    ["owner_request"]
  );
  return created.confirmation_id;
}

const statusOf = async (id: string): Promise<string> => (await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;
const decide = (s: Server, grantToken: string, id: string, decision: "approve" | "reject") =>
  post(s, "/confirmations", { grant_token: grantToken, action: "decide", parameters: { confirmation_id: id, decision } });

describe("A: godkjenning krever eierens step-up for ethvert verktøy (ekte HTTP, ekte grant, ekte bekreftelse)", () => {
  it("approve fra en eier-flate (web, desktop, mobil, api): utføres for begge verktøytyper, nøyaktig én gang", async () => {
    for (const tool of TOOLS) {
      for (const [channel, device] of OWNER_CHANNELS) {
        const before = withExecutor.executed.length;
        const id = await pending(tool);
        const res = await decide(withExecutor, await grantFor(channel, device), id, "approve");
        expect(res.status, `${tool.tool_id} fra ${channel}: ${JSON.stringify(res.body)}`).toBe(200);
        expect(withExecutor.executed.slice(before)).toEqual([{ tool: `${tool.tool_id}.${tool.action}`, channel }]);
        expect(await statusOf(id)).toBe("consumed");
      }
    }
  });

  it("approve fra enhver annen kanal: 403 step_up_required, ingenting utført og bekreftelsen venter fortsatt", async () => {
    for (const tool of TOOLS) {
      for (const [channel, device] of OTHER_CHANNELS) {
        const before = withExecutor.executed.length;
        const id = await pending(tool);
        const res = await decide(withExecutor, await grantFor(channel, device), id, "approve");
        expect(res.status, `${tool.tool_id} fra ${channel}: ${JSON.stringify(res.body)}`).toBe(403);
        expect(res.body).toEqual({ error: "step_up_required", reason: `step_up_required:channel_${channel}_not_allowed` });
        expect(withExecutor.executed.length, `${tool.tool_id} fra ${channel} utførte`).toBe(before);
        expect(await statusOf(id), `${tool.tool_id} fra ${channel}`).toBe("pending");
      }
    }
  });

  it("approve fra en eier-flate uten enhetssignatur (svakere styrke): 403, ingenting utført", async () => {
    const issued = await withTenantTransaction(app, TENANT, async (client) => {
      const session = `sess-sf20-active-${randomUUID().slice(0, 8)}`;
      await client.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1, $2, $3, 'closed', 'web', 'sf20-web')", [session, TENANT, PERSON]);
      return grants.issueOn(client, {
        tenant_id: TENANT, person_id: PERSON, device_id: "sf20-web", session_id: session, memory_space: "personal", channel: "web", auth_strength: "active",
        device_key_fingerprint: fingerprintPem(pem(keys.get("sf20-web") as { publicKey: KeyObject }))
      });
    });
    for (const tool of TOOLS) {
      const before = withExecutor.executed.length;
      const id = await pending(tool);
      const res = await decide(withExecutor, issued.grant_token, id, "approve");
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body).toEqual({ error: "step_up_required", reason: "step_up_required:signed_device_session" });
      expect(withExecutor.executed.length).toBe(before);
      expect(await statusOf(id)).toBe("pending");
    }
  });

  it("reject og list er lov fra alle kanaler (risikoreduserende)", async () => {
    for (const [channel, device] of [...OWNER_CHANNELS, ...OTHER_CHANNELS]) {
      const grant = await grantFor(channel, device);
      const id = await pending(TOOLS[0]);
      const listed = await post(withExecutor, "/confirmations", { grant_token: grant, action: "list" });
      expect(listed.status, `list ${channel}`).toBe(200);
      const res = await decide(withExecutor, grant, id, "reject");
      expect(res.status, `reject ${channel}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(await statusOf(id)).toBe("rejected");
    }
  });

  it("uten utfører (kun beslutning): samme krav før bekreftelsen kan merkes godkjent", async () => {
    for (const [channel, device] of OTHER_CHANNELS) {
      const id = await pending(TOOLS[0]);
      const res = await decide(withoutExecutor, await grantFor(channel, device), id, "approve");
      expect(res.status, `${channel}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(await statusOf(id), channel).toBe("pending");
    }
    for (const [channel, device] of OWNER_CHANNELS) {
      const id = await pending(TOOLS[0]);
      const res = await decide(withoutExecutor, await grantFor(channel, device), id, "approve");
      expect(res.status, `${channel}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(await statusOf(id), channel).toBe("approved");
    }
  });

  it("avslaget gis uten å røre noe: ukjent bekreftelse gir 403 fra en ikke-eier-flate og 404 fra en eier-flate", async () => {
    const missing = `conf-${randomUUID()}`;
    const denied = await decide(withExecutor, await grantFor("watch", "sf20-watch"), missing, "approve");
    expect(denied.status).toBe(403);
    const unknown = await decide(withExecutor, await grantFor("web", "sf20-web"), missing, "approve");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ error: "not_pending" });
  });
});
