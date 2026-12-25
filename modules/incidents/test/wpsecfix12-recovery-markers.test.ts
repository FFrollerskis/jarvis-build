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
 * WP-SECFIX12 R4: øyeblikksbildene gjenopprettingen leser kan være redigert. En markør er ikke den ekte verdien: tilbakerulling skriver den aldri til leverandøren, og den sier tydelig hvorfor den nekter.
 * Uten markør skrives de ekte verdiene som før.
 */
const identity: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-sf12m", memory_space_id: "business", session_id: "s", device_id: "d", channel: "api", auth_strength: "signed" };
const MARKER = "[REDACTED:connector_credential]";
const ZONE = "0123456789abcdef0123456789abcdef";

interface Call { action: string; parameters: Record<string, JsonValue> }

/** En gateway som svarer lesingene med `reads` og registrerer alt den blir bedt om. */
function fakeGateway(reads: Record<string, unknown>) {
  const calls: Call[] = [];
  const gateway = {
    execute: async (request: { action: string; parameters: Record<string, JsonValue> }) => {
      calls.push({ action: request.action, parameters: request.parameters });
      if (request.action in reads) return { ok: true, data: reads[request.action] };
      return { ok: true, external_id: "new-id" };
    }
  } as unknown as ToolGateway;
  const writes = (): Call[] => calls.filter((c) => /^(create|update|delete)_/.test(c.action));
  return { gateway, calls, writes };
}

const run = (action: string, execution: Record<string, unknown>, gateway: ToolGateway) =>
  CLOUDFLARE_RECOVERY_STRATEGIES[`cloudflare:${action}`]!({ gateway, identity, idempotencyKey: "k", execution: execution as never });

const record = { id: "rec-1", type: "A", name: "old.example.test", content: "192.0.2.1", ttl: 120, proxied: false, comment: "vanlig", priority: null };
const rule = { id: "r1", action: "block", expression: "(ip.src eq 192.0.2.9)", description: "vanlig", enabled: true, ratelimit: null, extra: {} };
const execution = (before: unknown, requested: Record<string, unknown> = {}) => ({
  requested_state: { zone_id: ZONE, record_id: "rec-1", phase: "http_request_firewall_custom", rule_id: "r1", setting_id: "ssl", ...requested },
  provider_receipt: { external_id: "rec-1" }, before_state: before, after_state: null
});

describe("R4: gjenoppretting skriver aldri en redigeringsmarkør", () => {
  it.each([
    ["delete_dns_record", { ...record, comment: `gammel ${MARKER}` }, { find_dns_records: { records: [] } }],
    ["delete_dns_record", { ...record, content: MARKER }, { find_dns_records: { records: [] } }],
    ["update_dns_record", { ...record, comment: "[REDACTED:github_token]" }, { get_dns_record: { ...record, comment: "ny" } }],
    ["update_dns_record", { ...record, content: `k=${MARKER}` }, { get_dns_record: record }],
    ["delete_waf_rule", { rules: [{ ...rule, description: MARKER }] }, { get_ruleset: { rules: [] } }],
    ["delete_waf_rule", { rules: [{ ...rule, expression: `x "${MARKER}"` }] }, { get_ruleset: { rules: [] } }],
    ["update_waf_rule", { rules: [{ ...rule, description: MARKER }] }, { get_ruleset: { rules: [{ ...rule, description: "ny" }] } }],
    ["update_zone_setting", { value: MARKER }, { get_zone_setting: { value: "full" } }]
  ] as const)("%s nekter når øyeblikksbildet har en markør: ingen skriving, tydelig grunn", async (action, before, reads) => {
    const t = fakeGateway(reads);
    const out = await run(action, execution(before), t.gateway);
    expect(out).toMatchObject({ status: "FAILED", result: { reason: "snapshot_contains_redaction_marker" } });
    expect(t.writes()).toEqual([]);
  });

  it("uten markør skrives de ekte verdiene (slettet DNS-post gjenskapes, endret regel settes tilbake)", async () => {
    const dns = fakeGateway({ find_dns_records: { records: [] } });
    await run("delete_dns_record", execution(record), dns.gateway);
    expect(dns.writes()).toEqual([{ action: "create_dns_record", parameters: { zone_id: ZONE, type: "A", name: "old.example.test", content: "192.0.2.1", ttl: 120, proxied: false, comment: "vanlig" } }]);
    const waf = fakeGateway({ get_ruleset: { rules: [{ ...rule, description: "ny" }] } });
    await run("update_waf_rule", execution({ rules: [rule] }), waf.gateway);
    expect(waf.writes()).toEqual([{ action: "update_waf_rule", parameters: { zone_id: ZONE, phase: "http_request_firewall_custom", rule_id: "r1", action: "block", expression: rule.expression, description: "vanlig", enabled: true } }]);
  });

  it("en markør i et felt gjenopprettingen ikke skriver (f.eks. sonenavnet i svaret) stopper ikke gjenopprettingen", async () => {
    const t = fakeGateway({ find_dns_records: { records: [] } });
    await run("delete_dns_record", execution({ ...record, zone_name: MARKER }), t.gateway);
    expect(t.writes().map((c) => c.action)).toEqual(["create_dns_record"]);
  });
});

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

describe("R4: gjenoppretting fra ledgeren og journalen", () => {
  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12m-"));
    const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
    stop = leased.stop;
    await leased.postgres.createDatabase("jarvis_test");
    adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
    adminPool.on("error", () => undefined);
    await runMigrations(adminPool);
    await adminPool.query("CREATE ROLE jarvis_sf12m LOGIN PASSWORD 'pw2'");
    await adminPool.query("GRANT jarvis_app TO jarvis_sf12m");
    await adminPool.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-sf12m','SF12M','business');
      INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
      INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-sf12m');
    `);
    appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12m", password: "pw2" });
  }, 240_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    await stop?.();
  }, 120_000);

  const seedLedger = (key: string, toolId: string, action: string, before: unknown) =>
    adminPool.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, before_state) VALUES ('tenant-sf12m', $1, $2, $3, 'succeeded', $4)", [key, toolId, action, JSON.stringify(before)]);
  const recover = (key: string, toolId: string, action: string, gateway: ToolGateway, parameters: Record<string, JsonValue>) =>
    attemptRecovery({ pool: appPool, gateway }, identity, { tenant_id: "tenant-sf12m", tool_id: toolId, action, idempotency_key: key, parameters });

  it("github:delete_branch: en markør i grennavnet eller sha-en gir FAILED uten create_branch; ellers gjenskapes grenen", async () => {
    await seedLedger("gh-1", "github", "delete_branch", { name: `feature/${MARKER}`, sha: "abc123" });
    const refused = fakeGateway({});
    expect(await recover("gh-1", "github", "delete_branch", refused.gateway, { repo: "o/r" })).toMatchObject({ status: "FAILED", recovery_result: { reason: "snapshot_contains_redaction_marker" } });
    expect(refused.calls).toEqual([]);
    await seedLedger("gh-2", "github", "delete_branch", { name: "feature/x", sha: "abc123", protected: false });
    const ok = fakeGateway({});
    expect(await recover("gh-2", "github", "delete_branch", ok.gateway, { repo: "o/r" })).toMatchObject({ status: "SUCCESS" });
    expect(ok.calls).toEqual([{ action: "create_branch", parameters: { repo: "o/r", branch: "feature/x", from_sha: "abc123" } }]);
  });

  it("docker:redeploy_container: en markør i avbildet gir FAILED uten kall; en markør i resten av inspeksjonen stopper ikke", async () => {
    const seed = async (key: string, before: Record<string, unknown>): Promise<void> => {
      await seedLedger(key, "docker", "redeploy_container", before);
      await adminPool.query(
        `INSERT INTO infra_executions (execution_id, tenant_id, target, tool_id, action, risk_class, idempotency_key, requested_operation, before_state, recovery_plan, verification_outcome)
         VALUES ($1, 'tenant-sf12m', 'web', 'docker', 'redeploy_container', 'D', $2, 'redeploy', $3, 'plan', 'SUCCESS')`,
        [`exec-${key}`, key, JSON.stringify(before)]
      );
    };
    await seed("dk-1", { image: MARKER, status: "running" });
    const refused = fakeGateway({});
    expect(await recover("dk-1", "docker", "redeploy_container", refused.gateway, { name: "web" })).toMatchObject({ status: "FAILED", recovery_result: { reason: "snapshot_contains_redaction_marker" } });
    expect(refused.calls).toEqual([]);
    await seed("dk-2", { image: "app:1", status: "running", env: ["TOKEN=[REDACTED]"] });
    const ok = fakeGateway({ inspect_container: { image: "app:1", status: "running" } });
    expect(await recover("dk-2", "docker", "redeploy_container", ok.gateway, { name: "web" })).toMatchObject({ status: "SUCCESS" });
    expect(ok.calls[0]).toEqual({ action: "redeploy_container", parameters: { name: "web", image: "app:1" } });
  });
});
