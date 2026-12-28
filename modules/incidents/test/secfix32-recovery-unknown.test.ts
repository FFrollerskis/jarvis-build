import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { CLOUDFLARE_RECOVERY_STRATEGIES } from "../src/cloudflare-recovery.ts";
import { attemptRecovery } from "../src/recovery.ts";

/**
 * WP-SECFIX32: en gjenoppretting med tidsavbrudd på skrivingen kan være utført - den meldes som UNKNOWN, aldri FAILED. Et entydig avslag er fortsatt FAILED.
 */
const identity: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-s32r", memory_space_id: "business", session_id: "s", device_id: "d", channel: "api", auth_strength: "signed" };
const ZONE = "0123456789abcdef0123456789abcdef";
const WRITES = /^(create|update|delete|start|stop|redeploy)_/;

function gatewayWith(reads: Record<string, unknown>, writeReason: string) {
  return {
    execute: async (request: { action: string }) => WRITES.test(request.action) ? { ok: false, reason: writeReason } : { ok: true, data: reads[request.action] }
  } as unknown as ToolGateway;
}

const CASES = [
  { name: "tidsavbrudd", reason: "tool_failed:tool_timeout", status: "UNKNOWN" },
  { name: "uført spor", reason: "postcondition_unverified:ledger_finalize_failed", status: "UNKNOWN" },
  { name: "entydig avslag", reason: "tool_failed:github_422", status: "FAILED" }
] as const;

const record = { id: "rec-1", type: "A", name: "old.example.test", content: "192.0.2.1", ttl: 120, proxied: false, comment: "vanlig", priority: null };
const rule = { id: "r1", action: "block", expression: "(ip.src eq 192.0.2.9)", description: "vanlig", enabled: true, ratelimit: null, extra: {} };
const execution = (before: unknown) => ({
  requested_state: { zone_id: ZONE, record_id: "rec-1", phase: "http_request_firewall_custom", rule_id: "r1" }, provider_receipt: { external_id: "rec-1" }, before_state: before, after_state: null
});

describe.each(CASES)("cloudflare-gjenoppretting: $name", ({ reason, status }) => {
  it.each([
    ["delete_dns_record", record, { find_dns_records: { records: [] } }],
    ["delete_waf_rule", { rules: [rule] }, { get_ruleset: { rules: [] } }],
    ["update_waf_rule", { rules: [rule] }, { get_ruleset: { rules: [{ ...rule, description: "ny" }] } }]
  ] as const)("%s", async (action, before, reads) => {
    const out = await CLOUDFLARE_RECOVERY_STRATEGIES[`cloudflare:${action}`]!({ gateway: gatewayWith(reads, reason), identity, idempotencyKey: "k", execution: execution(before) as never });
    expect(out).toMatchObject({ status, result: { reason } });
  });
});

describe("gjenoppretting fra ledgeren og journalen", () => {
  let stop: (() => Promise<void>) | undefined;
  let admin: pg.Pool;
  let app: pg.Pool;
  let seq = 0;

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-s32r-"));
    const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
    stop = leased.stop;
    await leased.postgres.createDatabase("jarvis_test");
    const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
    admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
    admin.on("error", () => undefined);
    await runMigrations(admin);
    await admin.query("CREATE ROLE jarvis_s32r LOGIN PASSWORD 'pw2'");
    await admin.query("GRANT jarvis_app TO jarvis_s32r");
    await admin.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-s32r','S32R','business');
      INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
      INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-s32r');
    `);
    app = createPool({ ...base, user: "jarvis_s32r", password: "pw2" });
  }, 240_000);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await stop?.();
  }, 120_000);

  const seed = async (tool: string, action: string, before: Record<string, unknown>): Promise<string> => {
    const key = `rk-${++seq}`;
    await admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, before_state) VALUES ('tenant-s32r', $1, $2, $3, 'succeeded', $4)", [key, tool, action, JSON.stringify(before)]);
    if (tool === "docker") {
      await admin.query(
        `INSERT INTO infra_executions (execution_id, tenant_id, target, tool_id, action, risk_class, idempotency_key, requested_operation, before_state, recovery_plan, verification_outcome)
         VALUES ($1, 'tenant-s32r', 'web', 'docker', $2, 'D', $3, $2, $4, 'plan', 'SUCCESS')`,
        [`exec-${key}`, action, key, JSON.stringify(before)]
      );
    }
    return key;
  };

  describe.each(CASES)("$name", ({ reason, status }) => {
    it.each([
      { tool: "github", action: "delete_branch", before: { name: "feature/x", sha: "abc123" }, parameters: { repo: "o/r" } },
      { tool: "docker", action: "redeploy_container", before: { image: "app:1", status: "running" }, parameters: { name: "web" } },
      { tool: "docker", action: "stop_container", before: { image: "app:1", status: "running" }, parameters: { name: "web" } }
    ])("$tool.$action", async ({ tool, action, before, parameters }) => {
      const key = await seed(tool, action, before);
      const out = await attemptRecovery({ pool: app, gateway: gatewayWith({}, reason) }, identity, { tenant_id: "tenant-s32r", tool_id: tool, action, idempotency_key: key, parameters: parameters as Record<string, JsonValue> });
      expect(out).toMatchObject({ status, recovery_result: { reason } });
    });
  });
});
