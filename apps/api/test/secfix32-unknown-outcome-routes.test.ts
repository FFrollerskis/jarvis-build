import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import type { OutboundFunnel } from "@jarvis/comms";
import type { ToolGateway, ToolResult } from "@jarvis/tool-gateway";
import { createOwnerPaymentIntent } from "../src/finance-actions.ts";
import { createApiServer } from "../src/server.ts";

/**
 * WP-SECFIX32: et ukjent eller ubekreftet utfall (tidsavbrudd, brudd/5xx etter sending, akseptert uten bekreftet etterbetingelse) er aldri «nektet»: skriverutene svarer 409 `outcome_unconfirmed`, bekreftelsesruten merker
 * svaret. Avslag FØR kallet er uendret. De ekte rutene kjøres over HTTP med stubbet grant/identitet og en gateway som gir svaret testen ber om - uten database.
 */
const OWNER: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-owner", memory_space_id: "business", session_id: "s-owner", device_id: "dev-owner", channel: "web", auth_strength: "signed" };
/** Ført ukjent utfall og ubekreftet: alle former gatewayen kan svare med. */
const UNKNOWN = [
  "tool_failed:tool_timeout",
  "tool_failed:outcome_unknown:transport_reset",
  "tool_failed:outcome_unknown:http_503",
  "postcondition_unverified:tool_timeout_outcome_unknown",
  "postcondition_unverified:readback_failed",
  "postcondition_mismatch"
];
const BEFORE_CALL = ["preflight_failed:tool_timeout", "kill_switch_active", "tool_failed:vendor_error_422"];
const synthetic = (tail: number): string => ["+47", "9", String(tail).padStart(7, "0")].join("");
const servers: Array<ReturnType<typeof createApiServer>> = [];

async function start(result: ToolResult, capabilityClass: "A" | "B" = "B"): Promise<{ url: string }> {
  const gateway = { execute: async () => result, get: (tool_id: string, action: string) => ({ tool_id, action, capability_class: capabilityClass }) } as unknown as ToolGateway;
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
    incidents: { gateway, service: {}, deployments: {}, controls: {}, infraGate: {}, pool: {} } as never,
    growthWrites: { experiments: true, executor: { gateway } },
    confirmations: {
      approveAndTake: async () => ({ confirmation_id: "c-1", tool_id: "t", action: "a", parameters: {} }),
      recordResult: async () => undefined, restoreUnexecuted: async () => true
    } as never,
    ownerGate: (identity: IdentityContext) => identity.person_id === OWNER.person_id,
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 }
  } as never);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
async function post(url: string, path: string, body: Record<string, JsonValue>): Promise<{ status: number; body: Record<string, any> }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "GRANT", ...body }) });
  return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
});

const WRITE_ROUTES: Array<{ path: string; action: string; body: Record<string, JsonValue> }> = [
  { path: "/growth/experiments", action: "add_experiment_variant", body: { action: "add_experiment_variant", parameters: {} } },
  { path: "/runrate/maintenance", action: "record_connector_maintenance", body: { action: "record_connector_maintenance", parameters: {} } },
  { path: "/owner-controls/connector-credentials", action: "set_connector_credential", body: { action: "set_connector_credential", parameters: {} } },
  { path: "/memory/proposals", action: "approve_proposal", body: { action: "approve_proposal", parameters: {} } },
  { path: "/executive/mutate", action: "pause_domain", body: { action: "pause_domain", parameters: {} } },
  { path: "/governance/mutate", action: "create_decision", body: { action: "create_decision", parameters: {} } },
  { path: "/comms/action", action: "send", body: { action: "send", idempotency_key: ["idem", "s32", "route"].join("-"), parameters: { channel: "sms", account_ref: synthetic(1), recipient: synthetic(2), purpose: "transactional", text: "hei" } } }
];

describe.each(WRITE_ROUTES)("$path", (route) => {
  it.each(UNKNOWN)("ukjent/ubekreftet utfall (%s): 409 outcome_unconfirmed", async (reason) => {
    const { url } = await start({ ok: false, reason });
    const r = await post(url, route.path, route.body);
    expect([r.status, r.body["error"], r.body["reason"]]).toEqual([409, "outcome_unconfirmed", reason]);
  });

  it.each(BEFORE_CALL)("avslag eller sikker feil (%s): uendret, aldri «ukjent»", async (reason) => {
    const { url } = await start({ ok: false, reason });
    const r = await post(url, route.path, route.body);
    expect(r.body["error"]).not.toBe("outcome_unconfirmed");
  });
});

it("en lesing (klasse A) med tidsavbrudd er uendret", async () => {
  const { url } = await start({ ok: false, reason: "tool_failed:tool_timeout" }, "A");
  const r = await post(url, "/executive/mutate", { action: "pause_domain", parameters: {} });
  expect(r.status).toBe(403);
});

describe("eierens betalingsutkast", () => {
  const input = { idempotency_key: "intent-s32-0001", purpose: "Test", amount_ore: 100, currency: "NOK" as const, vendor_name: "V", provider: "stripe" as const, account_code: "4000" };
  it.each(UNKNOWN)("ukjent utfall (%s): 409 outcome_unconfirmed", async (reason) => {
    expect(await createOwnerPaymentIntent({ execute: async () => ({ ok: false, reason }) }, OWNER, input)).toEqual({ ok: false, status: 409, error: "outcome_unconfirmed", reason });
  });
});

describe("bekreftelsesruten (godkjenn utfører)", () => {
  const approve = { action: "decide", parameters: { confirmation_id: "c-1", decision: "approve" } };
  it.each(UNKNOWN)("ukjent utfall (%s): svaret er merket", async (reason) => {
    const { url } = await start({ ok: false, reason });
    const r = await post(url, "/confirmations", approve);
    expect(r.status).toBe(409);
    expect(r.body["data"]).toMatchObject({ executed: true, outcome_unconfirmed: true, result: { ok: false, reason } });
  });

  it.each(BEFORE_CALL)("avslag eller sikker feil (%s): umerket", async (reason) => {
    const { url } = await start({ ok: false, reason });
    const r = await post(url, "/confirmations", approve);
    expect(r.body["data"]).not.toHaveProperty("outcome_unconfirmed");
  });
});
