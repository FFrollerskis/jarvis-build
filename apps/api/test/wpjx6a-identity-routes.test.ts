import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { handleIdentityProfileRoute, IDENTITY_PROFILE_PATH, IDENTITY_PROFILE_WRITE_PATH, type IdentityProfileApiDeps, type IdentityProfileRouteHelpers } from "../src/identity-profile-routes.ts";
import type { IdentityProfileResult, IdentityProfileVersion } from "../src/identity-profile-store.ts";

/**
 * WP-JX6a: rutens rekkefølge og inndata-regler, uten server og database (ekte HTTP og database dekkes av flyttesten). Rekkefølgen er sikkerhetsregelen: kropp/grant -> eier-porten ->
 * step-up (kun skriving) -> felt og typer -> tjenesten. Ingen avvisning når tjenesten.
 */
const identity = { person_id: "p-owner", tenant_id: "t-jx6a", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" } as IdentityContext;
const PROFILE: IdentityProfileVersion = { version: 3, name: "n", role: "r", mission: "m", values: "", working_style: "", active: true, previous_version: 2, restored_from_version: null, source: "owner_write", author_person_id: "p-owner", created_at: "2026-01-01T00:00:00.000Z", deactivated_at: null };

interface Call { fn: string; args: unknown[] }
interface Reply { status: number; body: Record<string, unknown>; headers: Record<string, string> | undefined }

function harness(options: { body: Record<string, unknown> | null; owner?: boolean; stepUp?: string; result?: IdentityProfileResult }): {
  deps: IdentityProfileApiDeps; h: IdentityProfileRouteHelpers; calls: Call[]; replies: Reply[];
} {
  const calls: Call[] = [];
  const replies: Reply[] = [];
  const note = (fn: string, ...args: unknown[]): void => void calls.push({ fn, args });
  const result = options.result ?? { ok: true, profile: PROFILE };
  const deps: IdentityProfileApiDeps = {
    active: async (t) => (note("active", t), PROFILE),
    history: async (t, limit) => (note("history", t, limit), [PROFILE]),
    save: async (i, input, expected) => (note("save", i, input, expected), result),
    rollback: async (i, version, expected) => (note("rollback", i, version, expected), result)
  };
  const h: IdentityProfileRouteHelpers = {
    authed: async (keys, maxBytes) => {
      note("authed", [...keys], maxBytes);
      return options.body === null ? null : { identity, body: options.body };
    },
    requireOwner: async (_i, subject) => (note("requireOwner", subject), options.owner ?? true),
    stepUp: (_i, action) => (note("stepUp", action), options.stepUp),
    json: (status, body, headers) => void replies.push({ status, body: body as Record<string, unknown>, headers }),
    requestId: () => "req-1"
  };
  return { deps, h, calls, replies };
}

const post = { method: "POST" } as IncomingMessage;
async function run(path: string, options: Parameters<typeof harness>[0], req: IncomingMessage = post): Promise<{ handled: boolean; calls: Call[]; replies: Reply[] }> {
  const { deps, h, calls, replies } = harness(options);
  const handled = await handleIdentityProfileRoute(req, path, deps, h);
  return { handled, calls, replies };
}
const names = (calls: Call[]): string[] => calls.map((c) => c.fn);
const SERVICE = ["active", "history", "save", "rollback"];
const touched = (calls: Call[]): string[] => names(calls).filter((n) => SERVICE.includes(n));

describe("hvilke forespørsler rutene tar", () => {
  it("kun POST på de to stiene; alt annet er ikke håndtert og rører ingenting", async () => {
    for (const [path, method] of [[IDENTITY_PROFILE_PATH, "GET"], [IDENTITY_PROFILE_WRITE_PATH, "PUT"], ["/owner/identity-profile/", "POST"], ["/owner/identity-profile/write/x", "POST"], ["/chat", "POST"]] as const) {
      const r = await run(path, { body: { action: "active" } }, { method } as IncomingMessage);
      expect([r.handled, r.calls.length, r.replies.length], `${method} ${path}`).toEqual([false, 0, 0]);
    }
  });

  it("avvist kropp/grant stopper før eier-porten; feltlisten og størrelsen er forskjellige for lesing og skriving", async () => {
    const read = await run(IDENTITY_PROFILE_PATH, { body: null });
    const write = await run(IDENTITY_PROFILE_WRITE_PATH, { body: null });
    expect([read.handled, write.handled]).toEqual([true, true]);
    expect(names(read.calls)).toEqual(["authed"]);
    expect(read.calls[0]!.args).toEqual([["action", "limit"], 1_024]);
    expect(write.calls[0]!.args).toEqual([["action", "profile", "version", "expected_version", "confirm"], 32_768]);
  });
});

describe("rekkefølgen: eier-porten, så step-up, så feltene", () => {
  it("ikke-eier når verken step-up, validering eller tjenesten (også med ugyldig kropp)", async () => {
    for (const [path, body, label] of [[IDENTITY_PROFILE_PATH, { action: "history", limit: 999 }, "history"], [IDENTITY_PROFILE_WRITE_PATH, { action: "slett-alt" }, "unknown"], [IDENTITY_PROFILE_WRITE_PATH, { action: "rollback" }, "rollback"]] as const) {
      const r = await run(path, { body, owner: false });
      expect(names(r.calls), label).toEqual(["authed", "requireOwner"]);
      expect(r.calls[1]!.args).toEqual([{ tool_id: "identity_profile", action: label }]);
      expect(r.replies).toEqual([]);
    }
  });

  it("skriving uten step-up er 403 med årsaken, uansett kropp; lesing krever ikke step-up", async () => {
    const r = await run(IDENTITY_PROFILE_WRITE_PATH, { body: { action: "rollback", version: "x" }, stepUp: "untrusted_channel" });
    expect(names(r.calls)).toEqual(["authed", "requireOwner", "stepUp"]);
    expect(r.calls[2]!.args).toEqual(["identity_profile_rollback"]);
    expect(r.replies).toEqual([{ status: 403, body: { error: "step_up_required", reason: "untrusted_channel", request_id: "req-1" }, headers: { "cache-control": "no-store" } }]);
    const read = await run(IDENTITY_PROFILE_PATH, { body: { action: "active" }, stepUp: "untrusted_channel" });
    expect(names(read.calls)).not.toContain("stepUp");
    expect(read.replies[0]!.status).toBe(200);
  });
});

describe("skriveruten", () => {
  const bad = async (body: Record<string, unknown>, reason: string): Promise<void> => {
    const r = await run(IDENTITY_PROFILE_WRITE_PATH, { body });
    expect(r.replies[0], JSON.stringify(body)).toEqual({ status: 400, body: { error: "malformed_request", reason, request_id: "req-1" }, headers: { "cache-control": "no-store" } });
    expect(touched(r.calls), JSON.stringify(body)).toEqual([]);
  };

  it("ukjent handling, lesehandling og feil type avvises", async () => {
    await bad({}, "action_not_allowed");
    await bad({ action: "active" }, "action_not_allowed");
    await bad({ action: "history" }, "action_not_allowed");
    await bad({ action: ["save"] }, "action_not_allowed");
    await bad({ action: "delete", profile: {} }, "action_not_allowed");
  });

  it("expected_version må være et heltall fra 0", async () => {
    for (const expected_version of [-1, 1.5, "1", null]) await bad({ action: "save", profile: {}, expected_version }, "expected_version");
  });

  it("save tar profile, ikke version/confirm; rollback tar version + confirm, ikke profile", async () => {
    await bad({ action: "save", profile: {}, version: 1 }, "field_not_allowed_for_action");
    await bad({ action: "save", profile: {}, confirm: true }, "field_not_allowed_for_action");
    await bad({ action: "rollback", version: 1, confirm: true, profile: {} }, "field_not_allowed_for_action");
  });

  it("tilbakerulling krever confirm:true (kun boolsk) og en gyldig versjon", async () => {
    for (const confirm of [undefined, false, "true", 1]) await bad({ action: "rollback", version: 1, confirm }, "confirm_required");
    for (const version of [undefined, 0, -3, 1.5, "1", null]) await bad({ action: "rollback", version, confirm: true }, "version");
  });

  it("gyldige kall går til tjenesten med grantets identitet, teksten og forventet versjon", async () => {
    const profile = { name: "x", role: "r", mission: "m" };
    const save = await run(IDENTITY_PROFILE_WRITE_PATH, { body: { action: "save", profile, expected_version: 0 } });
    expect(save.calls.at(-1)).toEqual({ fn: "save", args: [identity, profile, 0] });
    expect(save.replies).toEqual([{ status: 200, body: { ok: true, data: { profile: PROFILE } }, headers: { "cache-control": "no-store" } }]);
    const back = await run(IDENTITY_PROFILE_WRITE_PATH, { body: { action: "rollback", version: 2, confirm: true } });
    expect(back.calls.at(-1)).toEqual({ fn: "rollback", args: [identity, 2, undefined] });
    expect(back.replies[0]!.status).toBe(200);
  });

  it("tjenestens avslag får egen status og kode, uten teksten tilbake", async () => {
    const cases: ReadonlyArray<readonly [IdentityProfileResult, number, Record<string, unknown>]> = [
      [{ ok: false, error: "invalid_field", field: "name" }, 400, { error: "invalid_field", field: "name", request_id: "req-1" }],
      [{ ok: false, error: "secret_detected", field: "mission" }, 400, { error: "secret_detected", field: "mission", request_id: "req-1" }],
      [{ ok: false, error: "version_conflict", active_version: 4 }, 409, { error: "version_conflict", active_version: 4, request_id: "req-1" }],
      [{ ok: false, error: "already_active" }, 409, { error: "already_active", request_id: "req-1" }],
      [{ ok: false, error: "version_not_found" }, 404, { error: "not_found", request_id: "req-1" }]
    ];
    for (const [result, status, body] of cases) {
      const r = await run(IDENTITY_PROFILE_WRITE_PATH, { body: { action: "save", profile: { name: "x" } }, result });
      expect(r.replies).toEqual([{ status, body, headers: { "cache-control": "no-store" } }]);
    }
  });
});

describe("leseruten", () => {
  const bad = async (body: Record<string, unknown>, reason: string): Promise<void> => {
    const r = await run(IDENTITY_PROFILE_PATH, { body });
    expect(r.replies[0], JSON.stringify(body)).toMatchObject({ status: 400, body: { error: "malformed_request", reason } });
    expect(touched(r.calls), JSON.stringify(body)).toEqual([]);
  };

  it("kan aldri skrive: save og rollback er ukjente handlinger her", async () => {
    await bad({ action: "save" }, "action_not_allowed");
    await bad({ action: "rollback" }, "action_not_allowed");
    await bad({}, "action_not_allowed");
  });

  it("active tar ingen limit; history har limit 1-100 (standard 20)", async () => {
    await bad({ action: "active", limit: 5 }, "field_not_allowed_for_action");
    for (const limit of [0, 101, -1, 1.5, "5", null]) await bad({ action: "history", limit }, "limit");
    const dflt = await run(IDENTITY_PROFILE_PATH, { body: { action: "history" } });
    const max = await run(IDENTITY_PROFILE_PATH, { body: { action: "history", limit: 100 } });
    expect([dflt.calls.at(-1), max.calls.at(-1)]).toEqual([{ fn: "history", args: ["t-jx6a", 20] }, { fn: "history", args: ["t-jx6a", 100] }]);
    const active = await run(IDENTITY_PROFILE_PATH, { body: { action: "active" } });
    expect(active.calls.at(-1)).toEqual({ fn: "active", args: ["t-jx6a"] });
    expect(active.replies).toEqual([{ status: 200, body: { ok: true, data: { profile: PROFILE } }, headers: { "cache-control": "no-store" } }]);
    expect(dflt.replies[0]!.body).toEqual({ ok: true, data: { versions: [PROFILE] } });
  });
});
