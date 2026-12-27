import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import type { OutboundFunnel } from "@jarvis/comms";
import type { ToolGateway, ToolResult } from "@jarvis/tool-gateway";
import { createOwnerPaymentIntent } from "../src/finance-actions.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-SECFIX25: når en skriving kan ha utført uten at sporet kunne ferdigstilles, svarer skriverutene 409 `outcome_unconfirmed`, aldri «nektet». Lesinger og alle andre avslag er uendret.
 * De ekte rutene kjøres over HTTP med stubbet grant/identitet og en gateway som gir det svaret testen ber om - uten database.
 */
const OWNER: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-owner", memory_space_id: "business", session_id: "s-owner", device_id: "dev-owner", channel: "web", auth_strength: "signed" };
const LOST = "postcondition_unverified:ledger_finalize_failed";
const NESTED = "tool_failed:outcome_unknown:nested_call";
/** En lik skriving som fortsatt er uavklart: heller ikke det er «nektet». */
const IN_FLIGHT = "execution_in_flight_or_outcome_unknown";
const IN_FLIGHT_WRAPPED = "tool_failed:execution_in_flight_or_outcome_unknown";
/** Syntetiske numre settes sammen ved kjøring (ingen ekte-lignende verdier i repoet). */
const synthetic = (tail: number): string => ["+47", "9", String(tail).padStart(7, "0")].join("");

type Sent = { tool_id: string; action: string; idempotency_key?: string };
const servers: Array<ReturnType<typeof createApiServer>> = [];

async function start(result: ToolResult, gatewayExtras: { capabilityClass?: "A" | "B"; noGet?: boolean } = {}): Promise<{ url: string; sent: Sent[] }> {
  const sent: Sent[] = [];
  const get = (tool_id: string, action: string) => ({ tool_id, action, capability_class: gatewayExtras.capabilityClass ?? "B" });
  const gateway = {
    execute: async (req: Sent) => { sent.push(req); return result; },
    ...(gatewayExtras.noGet === true ? {} : { get })
  } as unknown as ToolGateway;
  const funnel = { replayState: async () => "none", evaluate: async () => ({ parsed: {}, decision: { allowed: true, denial_codes: [], rules: [] } }), summarize: () => ({ rules: [] }), recordDenial: async () => "x" } as unknown as OutboundFunnel;
  const server = createApiServer({
    identity: { resolveIdentity: async () => ({ ok: true, identity: OWNER }) } as never,
    grants: {
      verify: async (token: string) => (token === "GRANT"
        ? { ok: true, grant: { person_id: OWNER.person_id, tenant_id: OWNER.tenant_id, memory_space: OWNER.memory_space_id, session_id: OWNER.session_id, device_id: OWNER.device_id, channel: OWNER.channel, auth_strength: OWNER.auth_strength } }
        : { ok: false, reason: "grant_invalid" })
    } as never,
    sessions: {} as never, devices: {} as never, channelAuthority: {} as never, policy: {} as never, worker: {} as never, conversation: {} as never,
    executive: { gateway },
    comms: { outbound: { gateway: gateway as never, funnel } },
    // Vekstrutene ligger under driftsflaten; ingen av feltene den ellers bruker nås av disse rutene.
    incidents: { gateway, service: {}, deployments: {}, controls: {}, infraGate: {}, pool: {} } as never,
    growthWrites: { experiments: true, executor: { gateway } },
    ownerGate: (identity: IdentityContext) => identity.person_id === OWNER.person_id,
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 }
  } as never);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent };
}
async function post(url: string, path: string, body: Record<string, JsonValue>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "GRANT", ...body }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
});

/** `denied`: svaret et vanlig avslag gir på ruten; `needsLookup`: ruten krever `gateway.get` for å kjenne handlingen. */
const WRITE_ROUTES: Array<{ path: string; tool: string; action: string; body: Record<string, JsonValue>; denied?: number; needsLookup?: boolean }> = [
  { path: "/growth/experiments", tool: "growth", action: "add_experiment_variant", body: { action: "add_experiment_variant", parameters: {} }, denied: 200, needsLookup: true },
  { path: "/runrate/maintenance", tool: "run_rate", action: "record_connector_maintenance", body: { action: "record_connector_maintenance", parameters: {} } },
  { path: "/owner-controls/connector-credentials", tool: "owner_controls", action: "set_connector_credential", body: { action: "set_connector_credential", parameters: {} } },
  { path: "/memory/proposals", tool: "memory", action: "approve_proposal", body: { action: "approve_proposal", parameters: {} } },
  { path: "/executive/mutate", tool: "executive", action: "pause_domain", body: { action: "pause_domain", parameters: {} } },
  { path: "/governance/mutate", tool: "governance", action: "create_decision", body: { action: "create_decision", parameters: {} } },
  { path: "/comms/action", tool: "comms", action: "send", needsLookup: true, body: { action: "send", idempotency_key: ["idem", "s25", "route"].join("-"), parameters: { channel: "sms", account_ref: synthetic(1), recipient: synthetic(2), purpose: "transactional", text: "hei" } } }
];

describe.each(WRITE_ROUTES)("$path", (route) => {
  it.each([LOST, NESTED, IN_FLIGHT, IN_FLIGHT_WRAPPED])("uavklart utfall (%s): 409 outcome_unconfirmed, aldri «nektet»", async (reason) => {
    const { url, sent } = await start({ ok: false, reason });
    const r = await post(url, route.path, route.body);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "outcome_unconfirmed", reason, request_id: expect.any(String) });
    expect(sent.map((s) => [s.tool_id, s.action])).toEqual([[route.tool, route.action]]);
  });

  it("et vanlig avslag er uendret", async () => {
    const { url } = await start({ ok: false, reason: "kill_switch_active" });
    const r = await post(url, route.path, route.body);
    expect(r.status).toBe(route.denied ?? 403);
    expect(r.body).toMatchObject(route.denied === 200 ? { ok: false, reason: "kill_switch_active" } : { error: "tool_denied", reason: "kill_switch_active" });
  });

  it("en lesing (klasse A) er uendret, og en gateway uten definisjonsoppslag behandles som skriving", async () => {
    const read = await start({ ok: false, reason: LOST }, { capabilityClass: "A" });
    expect((await post(read.url, route.path, route.body)).status).toBe(route.denied ?? 403);
    if (route.needsLookup === true) return; // ruten krever `get` for å kjenne handlingen (uendret).
    const blind = await start({ ok: false, reason: LOST }, { noGet: true });
    expect((await post(blind.url, route.path, route.body)).status).toBe(409);
  });

  it("suksess er uendret", async () => {
    const { url } = await start({ ok: true, data: { done: true }, output_trust: "internal", deduplicated: false } as ToolResult);
    expect((await post(url, route.path, route.body)).status).toBe(200);
  });
});

describe("/runrate/maintenance", () => {
  it("sender ingen tilfeldig nøkkel: gatewayen reserverer sporet og vokter gjentak", async () => {
    const { url, sent } = await start({ ok: true, data: {}, output_trust: "internal", deduplicated: false } as ToolResult);
    expect((await post(url, "/runrate/maintenance", { action: "record_connector_maintenance", parameters: {} })).status).toBe(200);
    expect(sent[0]).not.toHaveProperty("idempotency_key");
  });
});

describe("eierens betalingsutkast (finance.create_payment_intent)", () => {
  const input = { idempotency_key: "intent-s25-0001", purpose: "Test", amount_ore: 100, currency: "NOK" as const, vendor_name: "V", provider: "stripe" as const, account_code: "4000" };
  const run = (result: ToolResult) => createOwnerPaymentIntent({ execute: async () => result }, OWNER, input);

  it.each([LOST, NESTED, IN_FLIGHT, IN_FLIGHT_WRAPPED])("uavklart utfall (%s): 409 outcome_unconfirmed", async (reason) => {
    expect(await run({ ok: false, reason })).toEqual({ ok: false, status: 409, error: "outcome_unconfirmed", reason });
  });

  it("andre avslag og domenefeil er uendret", async () => {
    expect(await run({ ok: false, reason: "kill_switch_active" })).toEqual({ ok: false, status: 403, error: "tool_denied", reason: "kill_switch_active" });
    expect(await run({ ok: false, reason: "tool_failed:vendor_not_found" })).toEqual({ ok: false, status: 404, error: "vendor_not_found", reason: "vendor_not_found" });
  });
});
