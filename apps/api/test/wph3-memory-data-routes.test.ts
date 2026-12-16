import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { MEMORY_DATA_ACTIONS, MEMORY_DATA_BODY_KEYS, handleMemoryDataRoute, type MemoryDataRouteHelpers } from "../src/memory-data-routes.ts";
import { MEMORY_DATA_PATH, MEMORY_DATA_TOOL_ID, type MemoryDataResult, type MemoryDataService } from "../src/memory-data.ts";
import { stepUpDenial } from "../src/step-up.ts";

/**
 * WP-H3 (JARVIS-060): rute-HÅNDTERERENS rekkefølge og validering, uten database og uten HTTP (falske hjelpere, falsk tjeneste). Beviser at porten er i RIKTIG rekkefølge og at ingenting når tjenesten før alle porter er passert:
 * kropp/grant (`authed`) -> eier (`requireOwner`) -> step-up -> handling -> omfang/felt -> tjeneste. En ikke-eier får 403 uansett hvordan kroppen ser ut (ingen validerings-orakel), og tjenesten kalles aldri.
 * Mot ekte server, ekte grants og ekte Postgres: `wph3-memory-data-routes-db.test.ts`.
 */
const OWNER: IdentityContext = { person_id: "person-r-owner", tenant_id: "tenant-r-a", memory_space_id: "personal", session_id: "s-r", device_id: "d-r", channel: "web", auth_strength: "signed" };

interface Harness {
  helpers: MemoryDataRouteHelpers;
  service: Pick<MemoryDataService, "export" | "plan" | "erase">;
  calls: string[];
  responses: Array<{ status: number; body: Record<string, unknown>; headers: Record<string, string> | undefined }>;
  authedArgs: Array<{ keys: readonly string[]; maxBytes: number | undefined }>;
  serviceArgs: Array<{ fn: string; identity: IdentityContext; scope: unknown; options?: unknown }>;
}

function harness(opts: { body?: Record<string, unknown> | null; owner?: boolean; stepUp?: (identity: IdentityContext, action: string) => string | undefined; identity?: IdentityContext; result?: MemoryDataResult<unknown> } = {}): Harness {
  const h: Harness = { helpers: undefined as never, service: undefined as never, calls: [], responses: [], authedArgs: [], serviceArgs: [] };
  const result = opts.result ?? { ok: true as const, data: { marker: "svar" } };
  h.service = {
    export: async (identity, scope, options) => { h.calls.push("service.export"); h.serviceArgs.push({ fn: "export", identity, scope, options }); return result as never; },
    plan: async (identity, scope) => { h.calls.push("service.plan"); h.serviceArgs.push({ fn: "plan", identity, scope }); return result as never; },
    erase: async (identity, scope, options) => { h.calls.push("service.erase"); h.serviceArgs.push({ fn: "erase", identity, scope, options }); return result as never; }
  };
  h.helpers = {
    authed: async (keys, maxBytes) => {
      h.calls.push("authed");
      h.authedArgs.push({ keys, maxBytes });
      if (opts.body === null) return null;
      return { identity: opts.identity ?? OWNER, body: opts.body ?? {} };
    },
    requireOwner: async (_identity, subject) => {
      h.calls.push(`requireOwner:${subject.tool_id}:${subject.action}`);
      if (opts.owner === false) {
        h.responses.push({ status: 403, body: { error: "owner_required" }, headers: undefined });
        return false;
      }
      return true;
    },
    stepUp: (identity, action) => {
      h.calls.push(`stepUp:${action}`);
      return (opts.stepUp ?? stepUpDenial)(identity, action);
    },
    json: (status, body, headers) => { h.responses.push({ status, body: body as Record<string, unknown>, headers }); },
    requestId: () => "req-r-1"
  };
  return h;
}

const run = async (h: Harness, pathname = MEMORY_DATA_PATH, method = "POST"): Promise<boolean> =>
  handleMemoryDataRoute({ method } as IncomingMessage, pathname, { service: h.service }, h.helpers);
const last = (h: Harness): { status: number; body: Record<string, unknown>; headers: Record<string, string> | undefined } => h.responses.at(-1) as never;

describe("sti og metode: kun POST /owner/memory-data er denne ruten", () => {
  it("annen sti eller metode gir `false` og rører ingenting (serveren faller til sin vanlige 404)", async () => {
    for (const [path, method] of [["/owner/memory-data/", "POST"], ["/owner/memory-datax", "POST"], ["/owner/memory", "POST"], [MEMORY_DATA_PATH, "GET"], [MEMORY_DATA_PATH, "PUT"], [MEMORY_DATA_PATH, "DELETE"], [MEMORY_DATA_PATH, "OPTIONS"]] as const) {
      const h = harness({ body: { action: "export", scope: "tenant" } });
      expect(await run(h, path, method), `${method} ${path}`).toBe(false);
      expect(h.calls, `${method} ${path}`).toEqual([]);
      expect(h.responses).toEqual([]);
    }
  });

  it("kroppsnøklene er en lukket liste uten identitetsfelt, og kroppen er liten (4096 byte)", async () => {
    const h = harness({ body: null });
    expect(await run(h)).toBe(true);
    expect(h.authedArgs).toHaveLength(1);
    expect(h.authedArgs[0]?.maxBytes).toBe(4_096);
    expect([...(h.authedArgs[0]?.keys ?? [])]).toEqual(["action", "scope", "space", "include_health", "idempotency_key", "confirm", "confirm_plan_digest"]);
    for (const forbidden of ["person_id", "tenant_id", "memory_space", "memory_space_id", "device_id", "session_id", "channel", "auth_strength", "request_id", "grant_token"]) {
      expect(MEMORY_DATA_BODY_KEYS as readonly string[], forbidden).not.toContain(forbidden);
    }
    expect([...MEMORY_DATA_ACTIONS]).toEqual(["export", "erasure_plan", "erase"]);
  });
});

describe("portene i riktig rekkefølge: authed -> eier -> step-up -> validering -> tjeneste", () => {
  it("avvist av `authed` (ugyldig kropp/grant): ruten er håndtert, og verken eier, step-up eller tjeneste er rørt", async () => {
    const h = harness({ body: null });
    expect(await run(h)).toBe(true);
    expect(h.calls).toEqual(["authed"]);
  });

  it("ikke-eier: 403 fra eier-porten FØR step-up og validering - uansett kropp (også en ugyldig), og tjenesten kalles aldri", async () => {
    for (const body of [{ action: "export", scope: "tenant" }, { action: "erase", scope: "tenant", confirm: true }, { action: "constructor" }, {}, { action: 7, scope: [] }, { scope: "tenant", space: "x", surprise: 1 }]) {
      const h = harness({ body, owner: false });
      expect(await run(h)).toBe(true);
      expect(h.calls.filter((c) => c.startsWith("stepUp") || c.startsWith("service"))).toEqual([]);
      expect(h.calls[1]).toMatch(/^requireOwner:memory_data:/);
      expect(last(h)).toMatchObject({ status: 403, body: { error: "owner_required" } });
    }
  });

  it("eier-porten får verktøy-id `memory_data` og HANDLINGEN som revisjonsmerke (ukjent/ugyldig handling blir `unknown`, aldri kroppens egen tekst)", async () => {
    for (const [body, label] of [[{ action: "export" }, "export"], [{ action: "erasure_plan" }, "erasure_plan"], [{ action: "erase" }, "erase"], [{ action: "<script>" }, "unknown"], [{ action: 12 }, "unknown"], [{}, "unknown"]] as const) {
      const h = harness({ body, owner: false });
      await run(h);
      expect(h.calls[1]).toBe(`requireOwner:${MEMORY_DATA_TOOL_ID}:${label}`);
    }
  });

  it("eier uten step-up: 403 `step_up_required` med årsakskoden, `no-store`, og tjenesten kalles ikke - for ALLE tre handlinger og ukjent handling", async () => {
    const weak = { ...OWNER, auth_strength: "active" as const };
    const voice = { ...OWNER, channel: "voice" as const };
    for (const action of ["export", "erasure_plan", "erase", "annet"]) {
      const a = harness({ body: { action, scope: "tenant" }, identity: weak });
      await run(a);
      expect(last(a)).toMatchObject({ status: 403, body: { error: "step_up_required", reason: "step_up_required:signed_device_session", request_id: "req-r-1" }, headers: { "cache-control": "no-store" } });
      expect(a.calls).toEqual(["authed", `requireOwner:memory_data:${action === "annet" ? "unknown" : action}`, `stepUp:memory_data_${action === "annet" ? "unknown" : action}`]);
      const b = harness({ body: { action, scope: "tenant" }, identity: voice });
      await run(b);
      expect(last(b).body).toMatchObject({ error: "step_up_required", reason: "step_up_required:channel_voice_not_allowed" });
      expect(b.calls.some((c) => c.startsWith("service"))).toBe(false);
    }
  });

  it("step-up kreves for ALLE tre handlinger (også eksport og slettplan): ingen handling er unntatt", async () => {
    for (const action of ["export", "erasure_plan", "erase"]) expect(stepUpDenial({ auth_strength: "active", channel: "web" }, `memory_data_${action}`)).toBe("step_up_required:signed_device_session");
  });
});

describe("handling, omfang og felt: 400 før tjenesten", () => {
  const bad = async (body: Record<string, unknown>): Promise<{ reason: unknown; h: Harness }> => {
    const h = harness({ body });
    await run(h);
    expect(last(h)).toMatchObject({ status: 400, body: { error: "malformed_request", request_id: "req-r-1" }, headers: { "cache-control": "no-store" } });
    expect(h.calls.some((c) => c.startsWith("service"))).toBe(false);
    return { reason: last(h).body["reason"], h };
  };

  it("ukjent eller manglende handling -> `action_not_allowed` (etter eier og step-up)", async () => {
    expect((await bad({ scope: "tenant" })).reason).toBe("action_not_allowed");
    expect((await bad({ action: "delete_everything", scope: "tenant" })).reason).toBe("action_not_allowed");
    expect((await bad({ action: ["export"], scope: "tenant" })).reason).toBe("action_not_allowed");
  });

  it("omfang: påkrevd og lukket (person, tenant, memory_space); `space` kun for memory_space (og da uten tomme/lange verdier)", async () => {
    for (const action of MEMORY_DATA_ACTIONS) {
      expect((await bad({ action })).reason, action).toBe("scope");
      expect((await bad({ action, scope: "universe" })).reason, action).toBe("scope");
      expect((await bad({ action, scope: 5 })).reason, action).toBe("scope");
      expect((await bad({ action, scope: "knowledge_source" })).reason, action).toBe("scope");
      expect((await bad({ action, scope: "conversation" })).reason, action).toBe("scope");
      expect((await bad({ action, scope: "memory_space" })).reason, action).toBe("space");
      expect((await bad({ action, scope: "memory_space", space: "" })).reason, action).toBe("space");
      expect((await bad({ action, scope: "memory_space", space: "x".repeat(41) })).reason, action).toBe("space");
      expect((await bad({ action, scope: "memory_space", space: 3 })).reason, action).toBe("space");
      expect((await bad({ action, scope: "person", space: "personal" })).reason, action).toBe("space_not_allowed");
      expect((await bad({ action, scope: "tenant", space: "personal" })).reason, action).toBe("space_not_allowed");
    }
  });

  it("felt som hører til én handling avvises på de andre: `confirm: true` på slettplan/eksport kan aldri leses som en sletting", async () => {
    for (const action of ["export", "erasure_plan"]) {
      for (const extra of [{ confirm: true }, { confirm: false }, { idempotency_key: "key-aaaaaaaa" }, { confirm_plan_digest: "a".repeat(64) }]) {
        expect((await bad({ action, scope: "tenant", ...extra })).reason, `${action} ${JSON.stringify(extra)}`).toBe("field_not_allowed_for_action");
      }
    }
    for (const action of ["erasure_plan", "erase"]) expect((await bad({ action, scope: "tenant", include_health: true, idempotency_key: "key-aaaaaaaa" })).reason, action).toBe("field_not_allowed_for_action");
  });

  it("eksport: `include_health` må være boolsk; erase: nøkkel, confirm og digest valideres strengt", async () => {
    expect((await bad({ action: "export", scope: "tenant", include_health: "true" })).reason).toBe("include_health");
    expect((await bad({ action: "export", scope: "tenant", include_health: 1 })).reason).toBe("include_health");
    for (const key of [undefined, "", "kort", "x".repeat(81), "mellom rom 123", "ø".repeat(10), 123456789, "-starter-med-strek", "ok-men-med-slash/123"]) {
      expect((await bad({ action: "erase", scope: "tenant", ...(key === undefined ? {} : { idempotency_key: key }) })).reason, String(key)).toBe("idempotency_key");
    }
    expect((await bad({ action: "erase", scope: "tenant", idempotency_key: "key-aaaaaaaa", confirm: "true" })).reason).toBe("confirm");
    for (const digest of ["", "abc", "A".repeat(64), "g".repeat(64), "a".repeat(63), "a".repeat(65), 12]) {
      expect((await bad({ action: "erase", scope: "tenant", idempotency_key: "key-aaaaaaaa", confirm_plan_digest: digest })).reason, String(digest)).toBe("confirm_plan_digest");
    }
  });
});

describe("gyldige forespørsler når tjenesten med identiteten fra grantet - aldri fra kroppen", () => {
  it("eksport: omfanget og `include_health` (kun `true` teller) går videre; svaret er 200 `{ ok, data }` med no-store", async () => {
    const h = harness({ body: { action: "export", scope: "memory_space", space: "business", include_health: true } });
    await run(h);
    expect(h.serviceArgs).toEqual([{ fn: "export", identity: OWNER, scope: { kind: "memory_space", space: "business" }, options: { includeHealth: true } }]);
    expect(last(h)).toEqual({ status: 200, body: { ok: true, data: { marker: "svar" } }, headers: { "cache-control": "no-store" } });
    const other = harness({ body: { action: "export", scope: "person" } });
    await run(other);
    expect(other.serviceArgs[0]).toMatchObject({ fn: "export", scope: { kind: "person" }, options: { includeHealth: false } });
    expect(other.serviceArgs[0]?.scope).not.toHaveProperty("space");
  });

  it("slettplan: kun omfanget; erase: nøkkel + `confirm === true` (kun ekte `true`) + digest", async () => {
    const plan = harness({ body: { action: "erasure_plan", scope: "tenant" } });
    await run(plan);
    expect(plan.serviceArgs).toEqual([{ fn: "plan", identity: OWNER, scope: { kind: "tenant" } }]);
    const digest = "ab".repeat(32);
    const erase = harness({ body: { action: "erase", scope: "memory_space", space: "home", idempotency_key: "erase-key-0001", confirm: true, confirm_plan_digest: digest } });
    await run(erase);
    expect(erase.serviceArgs).toEqual([{ fn: "erase", identity: OWNER, scope: { kind: "memory_space", space: "home" }, options: { idempotencyKey: "erase-key-0001", confirm: true, confirmPlanDigest: digest } }]);
    const noConfirm = harness({ body: { action: "erase", scope: "tenant", idempotency_key: "erase-key-0002" } });
    await run(noConfirm);
    expect(noConfirm.serviceArgs[0]?.options).toEqual({ idempotencyKey: "erase-key-0002", confirm: false, confirmPlanDigest: undefined });
  });

  it("identiteten som når tjenesten er NØYAKTIG den `authed` ga (tenant og person kan ikke komme fra kroppen)", async () => {
    const foreign: IdentityContext = { ...OWNER, tenant_id: "tenant-r-annen", person_id: "person-r-annen" };
    const h = harness({ body: { action: "erasure_plan", scope: "tenant" }, identity: foreign });
    await run(h);
    expect(h.serviceArgs[0]?.identity).toBe(foreign);
  });

  it("tjenestens avslag videreføres med status, kode, årsak og planen (writes: false) - og request_id, aldri en stack eller en intern melding", async () => {
    const plan = { plan_digest: "d".repeat(64) } as never;
    const h = harness({ body: { action: "erase", scope: "tenant", idempotency_key: "erase-key-0003", confirm: true }, result: { ok: false, status: 409, error: "confirmation_required", plan } });
    await run(h);
    expect(last(h)).toEqual({ status: 409, body: { error: "confirmation_required", data: { plan, writes: false }, request_id: "req-r-1" }, headers: { "cache-control": "no-store" } });
    const denied = harness({ body: { action: "erase", scope: "tenant", idempotency_key: "erase-key-0003", confirm: true }, result: { ok: false, status: 403, error: "policy_denied", reason: "kill_switch_active" } });
    await run(denied);
    expect(last(denied)).toEqual({ status: 403, body: { error: "policy_denied", reason: "kill_switch_active", request_id: "req-r-1" }, headers: { "cache-control": "no-store" } });
  });
});
