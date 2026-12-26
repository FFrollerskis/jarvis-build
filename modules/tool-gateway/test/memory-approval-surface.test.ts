import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Channel, IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, RuleBasedExtractor } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway } from "../src/gateway.ts";
import { MemorySearchTransport, memoryToolDefinitions } from "../src/memory-transport.ts";

/**
 * Godkjenning av et minneforslag skjer kun fra eierens skriftlige flater (web, desktop, api, mobile): tale, Telegram og andre kanaler får avslag som revideres, og forslaget blir stående. Ekte Postgres, ekte gateway.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let writer: MemoryWriter;
let gateway: ToolGateway;
const TENANT = "tenant-mas";

const identity = (channel: Channel): IdentityContext => ({
  person_id: "person-mas", tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-mas", device_id: "dev-mas", channel, auth_strength: "signed"
});
const statusOf = async (itemId: string): Promise<string> => (await admin.query<{ status: string }>("SELECT status FROM memory_items WHERE memory_item_id = $1", [itemId])).rows[0]!.status;
let seq = 0;
const proposal = async (): Promise<string> => {
  seq += 1;
  const outcome = await writer.propose(identity("web"), { subject: `flate.${seq}`, content: `Syntetisk forslag nummer ${seq} fra testen.` });
  return outcome.memory_item_id;
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mas-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mas LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_mas");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Flate','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-mas','Syntetisk eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-mas','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_mas", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  const embeddings = new LocalHashEmbedding();
  writer = new MemoryWriter(app, embeddings, new RuleBasedExtractor(), policy);
  gateway = new ToolGateway(app, policy, { name: "test", get: async () => "cred" });
  for (const definition of memoryToolDefinitions(new MemorySearchTransport(new MemoryRetriever(app, embeddings), writer))) gateway.register(definition);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const run = (channel: Channel, action: "approve_proposal" | "reject_proposal", itemId: string) =>
  gateway.execute({ identity: identity(channel), tool_id: "memory", action, parameters: { memory_item_id: itemId } });

describe("godkjenning av minneforslag: kun skriftlig eierflate", () => {
  it.each(["voice", "telegram", "watch", "slack", "discord", "twilio", "system"] as const)("%s: avslått og revidert, forslaget blir stående", async (channel) => {
    const itemId = await proposal();
    const reason = `written_surface_required:channel_${channel}_not_allowed`;
    expect(await run(channel, "approve_proposal", itemId)).toEqual({ ok: false, reason });
    expect(await statusOf(itemId)).toBe("quarantined");
    const audit = await admin.query("SELECT 1 FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND reason = $2", [TENANT, reason]);
    expect(audit.rowCount).toBeGreaterThan(0);
  });

  it.each(["web", "desktop", "api", "mobile"] as const)("%s: godkjent", async (channel) => {
    const itemId = await proposal();
    expect(await run(channel, "approve_proposal", itemId)).toMatchObject({ ok: true, data: { done: true } });
    expect(await statusOf(itemId)).toBe("active");
  });

  it("avvisning er ikke begrenset (den tar autoritet bort)", async () => {
    const itemId = await proposal();
    expect(await run("voice", "reject_proposal", itemId)).toMatchObject({ ok: true, data: { done: true } });
    expect(await statusOf(itemId)).toBe("invalidated");
  });

  it("skrivelaget selv nekter også (andre, uavhengige vern)", async () => {
    const itemId = await proposal();
    for (const channel of ["voice", "telegram"] as const) expect(await writer.promoteFromQuarantine(identity(channel), "personal", itemId)).toBe(false);
    expect(await statusOf(itemId)).toBe("quarantined");
    expect(await writer.promoteFromQuarantine(identity("web"), "personal", itemId)).toBe(true);
  });
});
