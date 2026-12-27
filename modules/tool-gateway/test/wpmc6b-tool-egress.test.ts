import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { AiEgressGate, PgAiEgressAuditSink, PgAiEgressReader, publishRegistryVersion, type AiEgressGateOptions } from "@jarvis/core";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, explainToolFailure, type ToolDefinition, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import { ConnectionsKit } from "../../core/test/support/connections-db.ts";

/**
 * WP-MC6b (K3): AI-grensen i `ToolGateway.execute` for verktøy som sender innhold til en AI-leverandør (bilde/video), mot ekte Postgres (runtime-rollen) og den ekte porten. `enforce`: nektet før hemmelighetsoppløsningen og uten
 * leverandørkall; `observe`: uendret atferd, men revidert; uten opsjonen: som før.
 */
const T = "tenant-mc6b-tool";
const OWNER = "person-mc6b-owner";
let kit: ConnectionsKit;
let policy: PolicyGateway;
let seq = 0;
const tenants: string[] = [];

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6b-tool", [T]);
  await kit.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier') ON CONFLICT DO NOTHING", [OWNER]);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

async function freshTenant(): Promise<string> {
  const tenant = `tenant-mc6b-tool-${++seq}`;
  await kit.addTenant(tenant);
  await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  tenants.push(tenant);
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: tenants } });
  return tenant;
}

const identity = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: "sess-mc6b", device_id: "dev-pc", channel: "api", auth_strength: "active" });

class Transport implements ToolTransport {
  readonly actions: string[] = [];
  async invoke(action: string, _p: Record<string, JsonValue>, _c: string, _x: ToolInvocationContext): Promise<{ data?: JsonValue }> {
    this.actions.push(action);
    return { data: { ok: true } };
  }
}

function rig(egress?: AiEgressGate) {
  const gets: string[] = [];
  const transport = new Transport();
  const secrets = { name: "spy", get: async (ref: string) => { gets.push(ref); return "secret-value-for-test"; } };
  const gw = new ToolGateway(kit.db.app, policy, secrets, undefined, undefined, egress === undefined ? {} : { aiEgress: egress });
  const def = (tool_id: string, action: string, capability_class: "A" | "B"): ToolDefinition => ({
    tool_id, action, description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"], capability_class, scopes: [], reversible: true,
    rollback_procedure: "manuell rutine", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "JARVIS_OPENAI_IMAGES_API_KEY", output_trust: "internal", transport
  }) as ToolDefinition;
  gw.register(def("openai_images", "generate_image", "B"));
  gw.register(def("openai_images", "list_models", "A"));
  gw.register(def("runway", "generate_video", "B"));
  return { gw, transport, gets };
}

const gate = (mode: "observe" | "enforce", over: Partial<AiEgressGateOptions> = {}) => new AiEgressGate({ mode, reader: new PgAiEgressReader(kit.db.app), audit: new PgAiEgressAuditSink(kit.db.app), log: () => undefined, ...over });
const generate = (gw: ToolGateway, tenant: string, over: Record<string, unknown> = {}) =>
  gw.execute({ identity: identity(tenant), tool_id: "openai_images", action: "generate_image", parameters: { prompt: "syntetisk" }, ...over } as Parameters<ToolGateway["execute"]>[0]);

async function approveImages(tenant: string): Promise<void> {
  await publishRegistryVersion(kit.db.admin, { provider_id: "openai_images", service: "image", verification: { status: "VERIFIED", evidence_ref: "doc:images", verification_owner: "platform_owner" } }, { actor_person_id: "owner-1", audit_tenant_id: tenant, change_reason: "owner_cli", dry_run: false });
  await kit.providers.seedForOrganization(tenant, ["openai_images"], "person:owner-1");
  await kit.passProvider(tenant, "openai_images");
}
const egressAudits = async (tenant: string) => (await kit.db.admin.query("SELECT type, reason, action, payload FROM audit_events WHERE tenant_id = $1 AND type IN ('ai_egress.denied','ai_egress.would_deny') ORDER BY at", [tenant])).rows as Array<{ type: string; reason: string; action: string; payload: Record<string, unknown> }>;

describe("WP-MC6b: AI-grensen i ToolGateway", () => {
  it("enforce uten godkjenning: nektet FØR hemmeligheten leses og uten leverandørkall; revidert uten innhold", async () => {
    const t = await freshTenant();
    const r = rig(gate("enforce"));
    expect(await generate(r.gw, t)).toEqual({ ok: false, reason: "ai_egress_denied" });
    expect(r.gets).toEqual([]);
    expect(r.transport.actions).toEqual([]);
    const audits = await egressAudits(t);
    expect(audits).toEqual([{ type: "ai_egress.denied", reason: "provider_terms_not_approved", action: "tool_gateway", payload: { provider_id: "openai_images", service: "image", data_class: "S2", locality: "external", purpose: "openai_images.generate_image" } }]);
  });

  it("enforce med registergodkjenning og org-verifisering: kallet går; en lesehandling spør aldri porten", async () => {
    const t = await freshTenant();
    await approveImages(t);
    const r = rig(gate("enforce"));
    const out = await generate(r.gw, t);
    expect(out.ok).toBe(true);
    expect(r.transport.actions).toEqual(["generate_image"]);
    expect((await r.gw.execute({ identity: identity(t), tool_id: "openai_images", action: "list_models", parameters: {} })).ok).toBe(true);
    expect(await egressAudits(t)).toEqual([]);
    // Video-leverandøren er ikke godkjent: nektet (hver leverandør for seg).
    expect(await r.gw.execute({ identity: identity(t), tool_id: "runway", action: "generate_video", parameters: { prompt: "x" } })).toEqual({ ok: false, reason: "ai_egress_denied" });
    expect(r.transport.actions).toEqual(["generate_image", "list_models"]);
  });

  it("begrenset opprinnelse er S3: nektet i enforce også for en godkjent leverandør", async () => {
    const t = await freshTenant();
    await approveImages(t);
    const r = rig(gate("enforce"));
    expect(await generate(r.gw, t, { restrictedOrigin: true })).toEqual({ ok: false, reason: "ai_egress_denied" });
    expect(r.transport.actions).toEqual([]);
    expect((await egressAudits(t)).map((a) => a.reason)).toEqual(["restricted_never_external"]);
  });

  it("observe: atferden er uendret, «ville nektet» revideres; uten opsjonen spørres ingenting", async () => {
    const t = await freshTenant();
    const r = rig(gate("observe"));
    expect((await r.gw.execute({ identity: identity(t), tool_id: "runway", action: "generate_video", parameters: { prompt: "x" } })).ok).toBe(true);
    expect(r.transport.actions).toEqual(["generate_video"]);
    expect((await egressAudits(t)).map((a) => [a.type, a.reason])).toEqual([["ai_egress.would_deny", "provider_terms_not_approved"]]);
    const u = await freshTenant();
    const off = rig();
    expect((await off.gw.execute({ identity: identity(u), tool_id: "runway", action: "generate_video", parameters: { prompt: "x" } })).ok).toBe(true);
    expect(off.transport.actions).toEqual(["generate_video"]);
    expect(await egressAudits(u)).toEqual([]);
  });

  it("portfeil i enforce = nekt (fail closed)", async () => {
    const t = await freshTenant();
    const r = rig(gate("enforce", { reader: { facts: async () => { throw new Error("db nede"); } } }));
    expect(await generate(r.gw, t)).toEqual({ ok: false, reason: "ai_egress_denied" });
    expect(r.transport.actions).toEqual([]);
    expect((await egressAudits(t)).map((a) => a.reason)).toEqual(["egress_unavailable"]);
  });

  it("forklaringen til modellen sier at ingenting ble sendt, uten årsaksdetaljer", () => {
    const explained = explainToolFailure("ai_egress_denied", { tool_id: "openai_images", action: "generate_image" });
    expect(explained.retry).toBe("never");
    expect(explained.message).toContain("ingenting er sendt");
    expect(explained.message).not.toMatch(/verifis|DPA|S[0-3]\b|vilkår/i);
  });
});
