import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ChannelSessionAuthority, ContextBuilder, DeviceService, IdentityService, MessageStore, SessionGrantService, SessionService, createPool, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DeploymentService, IncidentService } from "@jarvis/incidents";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, InfraExecutionGate, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import type { JsonValue } from "@jarvis/contracts";
import { ToolGateway, type SecretProvider, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { ownerPredicate } from "../src/control-center/register.ts";
import { createApiServer } from "../src/server.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-SYSFIX1: en nektet credential-binding er et AUTORISASJONSavslag (403 `tool_denied` + gatewayens årsakskode), ikke en leverandørfeil. Bevises på de to inntakene `/incidents/evidence/acquire_logs` og
 * `/deployments/ingest/github` med ekte `ToolGateway` og binding til eieren. En ekte feil hos leverandøren er fortsatt 502.
 */

const TENANT_OWNER = "tenant-intake-a";
const TENANT_OTHER = "tenant-intake-b";

const owner = { person_id: "person-intake-a", tenant_id: TENANT_OWNER, memory_space: "business", channel: "api", device_id: "dev-a", session_id: "sess-a", auth_strength: "active" } as const;
const other = { person_id: "person-intake-b", tenant_id: TENANT_OTHER, memory_space: "business", channel: "api", device_id: "dev-b", session_id: "sess-b", auth_strength: "active" } as const;

const keys: Record<string, TestDeviceKey> = { "dev-a": generateDeviceKey(), "dev-b": generateDeviceKey() };

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let server: ReturnType<typeof createApiServer>;
let baseUrl: string;
let providerDown = false;
const invoked: string[] = [];

const transport: ToolTransport = {
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    invoked.push(action);
    if (providerDown) throw new Error("provider_outage_simulated");
    if (action === "get_logs") return { data: [] };
    return { external_id: "1", data: { id: "1", name: "CI", status: "completed", conclusion: "success", head_sha: "abc123", head_branch: "main", html_url: "https://example.invalid/run/1", created_at: "2026-08-22T09:00:00Z" } };
  }
};

function definitions(): ToolDefinition[] {
  const record = (fields: Record<string, z.ZodTypeAny>) => z.object(fields).strict() as unknown as ToolDefinition["input_schema"];
  const base = { reversible: true, rollback_procedure: "ingen (lesing)", idempotent_external: true, timeout_ms: 10_000, rate_limit_per_minute: 60, output_trust: "untrusted" as const, capability_class: "A" as const, transport };
  return [
    { ...base, tool_id: "docker", action: "get_logs", description: "test", scopes: ["docker:read"], credential_ref: "FAKE_DOCKER_BIN", input_schema: record({ name: z.string(), since: z.string().optional(), until: z.string().optional(), tail: z.number().optional() }) },
    { ...base, tool_id: "github", action: "get_workflow_run", description: "test", scopes: ["repo:read"], credential_ref: "FAKE_GITHUB_TOKEN", input_schema: record({ repo: z.string(), run_id: z.string() }) },
    { ...base, tool_id: "github", action: "get_commit", description: "test", scopes: ["repo:read"], credential_ref: "FAKE_GITHUB_TOKEN", input_schema: record({ repo: z.string(), ref: z.string() }) }
  ];
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-intake-denied-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_test_intake LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_test_intake");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT_OWNER}','A','business'), ('${TENANT_OTHER}','B','business');
    INSERT INTO people (person_id, display_name) VALUES ('${owner.person_id}','A'), ('${other.person_id}','B');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${owner.person_id}','${TENANT_OWNER}'), ('${other.person_id}','${TENANT_OTHER}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-a','${TENANT_OWNER}','business'), ('sp-b','${TENANT_OTHER}','business');
  `);
  await adminPool.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ('dev-a',$1,$3,'api',$5), ('dev-b',$2,$4,'api',$6)",
    [TENANT_OWNER, TENANT_OTHER, owner.person_id, other.person_id, keys["dev-a"]!.publicKeyPem, keys["dev-b"]!.publicKeyPem]
  );
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_test_intake", password: "pw2" });

  const infraGate = new InfraExecutionGate();
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), infraGate, infraToolIds: new Set(["docker"]),
    authority: { owner_person_id: owner.person_id, owner_tenants: [TENANT_OWNER] }
  });
  const secrets: SecretProvider = { name: "fake", get: async () => ["fake", "intake", "credential"].join("-") };
  // Samme binding som i drift (security-gateway-wiring): kun eieren i eierens tenant får bruke leverandørtilkoblingene.
  const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { credentialBinding: { owner_person_id: owner.person_id, owner_tenants: [TENANT_OWNER], internalRefs: new Set() } });
  for (const def of definitions()) gateway.register(def);

  const incidents = new IncidentService(appPool);
  const deployments = new DeploymentService(appPool);
  const trace = new MemoryTraceSink();
  const queue = new PgTaskQueue(appPool);
  const identityService = new IdentityService(appPool);
  const sessionService = new SessionService(appPool);
  const deviceService = new DeviceService(appPool);
  const grantService = new SessionGrantService(appPool);
  const tasks = new TaskService(appPool, queue, policy);
  const worker = new InProcessWorker(queue, 60);
  server = createApiServer({
    identity: identityService, sessions: sessionService, devices: deviceService, grants: grantService,
    channelAuthority: new ChannelSessionAuthority({ pool: appPool, devices: deviceService, sessions: sessionService, identity: identityService, grants: grantService }),
    policy, worker, tasks,
    ownerGate: ownerPredicate({ owner_person_id: owner.person_id, owner_tenants: [TENANT_OWNER] }),
    conversation: new ConversationEngine({
      messages: new MessageStore(appPool), context: new ContextBuilder(appPool),
      gateway: new ModelGateway({ pool: appPool, trace, providers: [new ScriptedAdapter(() => "ok")] }), tasks, worker, trace
    }),
    incidents: { service: incidents, deployments, gateway, infraGate, pool: appPool }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 240_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

async function post(path: string, who: typeof owner | typeof other, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, grant_token: await mintGrant(baseUrl, who, keys[who.device_id]!) })
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const LOGS = { path: "/incidents/evidence/acquire_logs", body: { incident_id: "inc-1", container: "app" } };
const GITHUB = { path: "/deployments/ingest/github", body: { repo: "example/repo", workflow_run_id: "1" } };

describe.each([LOGS, GITHUB])("$path: nektet credential-binding", ({ path, body }) => {
  it("en identitet uten binding får 403 tool_denied med gatewayens årsakskode, og ingenting går til leverandøren", async () => {
    invoked.length = 0;
    const result = await post(path, other, body);
    expect([result.status, result.body["error"], result.body["reason"]]).toEqual([403, "tool_denied", "credential_not_bound_to_identity"]);
    expect(typeof result.body["request_id"]).toBe("string");
    expect(invoked).toEqual([]);
  });

  it("en ekte feil hos leverandøren er fortsatt 502", async () => {
    providerDown = true;
    try {
      const result = await post(path, owner, body);
      expect(result.status).toBe(502);
      expect(String(result.body["reason"])).toContain("provider_outage_simulated");
    } finally { providerDown = false; }
  });
});
