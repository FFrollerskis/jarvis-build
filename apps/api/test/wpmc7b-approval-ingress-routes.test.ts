import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-MC7b: `/executive/mutate`, `/executive/query` og godkjenningen i `/confirmations` tar et valgfritt signert `approval` og sender det UENDRET til `ToolGateway.execute` for akkurat det kallet - men KUN når inngangen er på (`signedApprovalIngress`,
 * det vil si authority v2 i `enforce`). Uten den er `approval` et ukjent felt (som før). En manglende godkjenning brenner ikke bekreftelsen.
 */
interface Call { tool_id: string; action: string; parameters: unknown; approval?: unknown; person: string; idempotency_key?: string }

const REQUEST = { contract_version: 2, tool_id: "executive", action: "cancel_task", request_digest: "d".repeat(64), reason: "approval_required" };
const SIGNED = { contract_version: 2, signature: "c2ln", nested: { a: [1, 2] } };

const state = {
  calls: [] as Call[],
  taken: [] as string[],
  restored: [] as string[],
  recorded: [] as Array<{ id: string; result: unknown }>,
  ran: [] as Array<boolean | undefined>,
  restoreWorks: true,
  authStrength: "signed"
};

function makeDeps(ingress: boolean): ApiDeps {
  return {
    ...(ingress ? { signedApprovalIngress: true } : {}),
    grants: { verify: async () => ({ ok: true, grant: { person_id: "p1", tenant_id: "t1", memory_space: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: state.authStrength } }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    executive: {
      gateway: {
        get: (tool: string) => (tool === "finance_stripe" ? { step_up_required: true } : undefined),
        execute: async (call: { identity: { person_id: string }; tool_id: string; action: string; parameters: unknown; approval?: unknown; idempotency_key?: string }) => {
          const { identity, ...rest } = call;
          state.calls.push({ ...rest, person: identity.person_id });
          // Verktøyet «krever godkjenning»: uten den avslås det med det som skal signeres; med en (riktig) kjøres det; en annen avslås uten `approval_request`.
          if (call.action === "needs_approval" || call.action === "cancel_task" || call.action === "get_attention_queue") {
            if (call.approval === undefined) return { ok: false, reason: "approval_required", approval_request: REQUEST };
            return (call.approval as { signature?: string }).signature === SIGNED.signature ? { ok: true, data: { done: true } } : { ok: false, reason: "approval_invalid" };
          }
          return { ok: true, data: { id: "t1" }, external_id: "ext-1" };
        }
      }
    },
    confirmations: {
      peekPending: async (_who: unknown, id: string) => (id === "conf-money" ? { tool_id: "finance_stripe", action: "submit_refund" } : null),
      listPending: async () => [],
      approveAndTake: async (_who: unknown, id: string) => {
        if (state.taken.includes(id)) return null;
        state.taken.push(id);
        return { confirmation_id: id, tool_id: id === "conf-money" ? "finance_stripe" : "todoist", action: id === "conf-plain" ? "create_task" : "needs_approval", parameters: { tenant_id: "t1", refund_id: "r1" }, taint_reasons: [] };
      },
      restoreUnexecuted: async (who: { person_id: string; tenant_id: string }, id: string) => {
        state.restored.push(`${who.tenant_id}:${who.person_id}:${id}`);
        if (!state.restoreWorks) return false;
        state.taken.splice(state.taken.indexOf(id), 1);
        return true;
      },
      recordResult: async (_who: unknown, id: string, result: unknown, options?: { ran?: boolean }) => { state.recorded.push({ id, result }); state.ran.push(options?.ran); },
      decide: async (_who: unknown, id: string) => (id === "conf-busy" ? "in_progress" : id !== "conf-gone")
    }
  } as unknown as ApiDeps;
}

const servers: Array<() => Promise<void>> = [];
let on = "";
let off = "";
async function start(ingress: boolean): Promise<string> {
  const server = createApiServer(makeDeps(ingress));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => { on = await start(true); off = await start(false); });
afterAll(async () => { for (const close of servers) await close(); });
beforeEach(() => { state.calls.length = 0; state.taken.length = 0; state.restored.length = 0; state.recorded.length = 0; state.ran.length = 0; state.restoreWorks = true; state.authStrength = "signed"; });

async function post(base: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "grant", ...body }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const mutate = { action: "cancel_task", parameters: { task_id: "task-1" } };
const query = { action: "get_attention_queue", parameters: {} };
const approve = (id: string) => ({ action: "decide", parameters: { confirmation_id: id, decision: "approve" } });

describe("videresending (inngangen på)", () => {
  for (const [path, body] of [["/executive/mutate", mutate], ["/executive/query", query]] as const) {
    it(`${path}: godkjenningen går uendret til akkurat dette kallet, og uten den følger det ingen nøkkel med`, async () => {
      const allowed = await post(on, path, { ...body, approval: SIGNED });
      expect(allowed.status).toBe(200);
      expect(state.calls).toHaveLength(1);
      expect(state.calls[0]).toEqual({ tool_id: "executive", action: body.action, parameters: body.parameters, approval: SIGNED, person: "p1" });
      await post(on, path, body);
      expect(Object.keys(state.calls[1] as Call)).not.toContain("approval");
    });

    it(`${path}: manglende godkjenning svarer med det som skal signeres; en ugyldig gjør det ikke`, async () => {
      const missing = await post(on, path, body);
      expect(missing.status).toBe(403);
      expect(missing.body).toEqual({ error: "tool_denied", reason: "approval_required", approval_request: REQUEST });
      const invalid = await post(on, path, { ...body, approval: { ...SIGNED, signature: "annen" } });
      expect(invalid.status).toBe(403);
      expect(invalid.body).toEqual({ error: "tool_denied", reason: "approval_invalid" });
    });

    it(`${path}: en verdi som ikke er et objekt avvises før kallet (400 approval_malformed)`, async () => {
      for (const approval of [null, "x", 7, [SIGNED]]) {
        const res = await post(on, path, { ...body, approval });
        expect(res.status, JSON.stringify(approval)).toBe(400);
        expect(res.body["reason"]).toBe("approval_malformed");
      }
      expect(state.calls).toEqual([]);
    });
  }
});

describe("/confirmations (inngangen på)", () => {
  it("manglende godkjenning brenner ikke bekreftelsen: 409 med `approval_request`, ingenting lagret, og godkjenningen lykkes deretter med signatur", async () => {
    const first = await post(on, "/confirmations", approve("conf-1"));
    expect(first.status).toBe(409);
    expect(first.body).toEqual({
      ok: false,
      data: { confirmation_id: "conf-1", decision: "approve", executed: false, tool: "todoist.needs_approval", result: { ok: false, reason: "approval_required" } },
      approval_request: REQUEST
    });
    expect(state.restored).toEqual(["t1:p1:conf-1"]);
    expect(state.recorded).toEqual([]);
    const second = await post(on, "/confirmations", { ...approve("conf-1"), approval: SIGNED });
    expect(second.status).toBe(200);
    expect(state.calls.at(-1)).toEqual({ tool_id: "todoist", action: "needs_approval", parameters: { tenant_id: "t1", refund_id: "r1" }, approval: SIGNED, person: "p1", idempotency_key: "confirmation:conf-1" });
    expect(state.recorded).toEqual([{ id: "conf-1", result: { ok: true, data: { done: true }, external_id: null } }]);
  });

  it("kan bekreftelsen ikke gjenopprettes (f.eks. tilbakekalt enhet), lagres avslaget som før og ingen `approval_request` gis", async () => {
    state.restoreWorks = false;
    const res = await post(on, "/confirmations", approve("conf-2"));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, data: { confirmation_id: "conf-2", decision: "approve", executed: true, tool: "todoist.needs_approval", result: { ok: false, reason: "approval_required" } } });
    expect(state.recorded).toEqual([{ id: "conf-2", result: { ok: false, reason: "approval_required" } }]);
    // ingenting ble kjørt: ledgeren får ikke «godkjent»
    expect(state.ran).toEqual([false]);
  });

  it("et kall som faktisk kjøres (med eller uten suksess) lagres med `ran` sann, så utfallet settes", async () => {
    await post(on, "/confirmations", approve("conf-plain"));
    await post(on, "/confirmations", { ...approve("conf-3b"), approval: { ...SIGNED, signature: "annen" } });
    expect(state.ran).toEqual([true, true]);
  });

  it("nei mens en godkjenning er under behandling sier det (200 med `approval_in_progress`); ellers er svaret som før, og et ukjent kort gir 404", async () => {
    const reject = (id: string) => post(on, "/confirmations", { action: "decide", parameters: { confirmation_id: id, decision: "reject" } });
    expect(await reject("conf-busy")).toEqual({ status: 200, body: { ok: true, data: { confirmation_id: "conf-busy", decision: "reject", approval_in_progress: true } } });
    expect(await reject("conf-idle")).toEqual({ status: 200, body: { ok: true, data: { confirmation_id: "conf-idle", decision: "reject" } } });
    expect((await reject("conf-gone")).status).toBe(404);
  });

  it("en ugyldig godkjenning forbruker som før (ingen gjenoppretting), og uten `approval_request`", async () => {
    const res = await post(on, "/confirmations", { ...approve("conf-3"), approval: { ...SIGNED, signature: "annen" } });
    expect(res.status).toBe(409);
    expect(res.body["approval_request"]).toBeUndefined();
    expect(state.restored).toEqual([]);
    expect(state.recorded).toEqual([{ id: "conf-3", result: { ok: false, reason: "approval_invalid" } }]);
  });

  it("godkjenning uten signaturkrav kjøres som før, uten `approval` til verktøyporten", async () => {
    const res = await post(on, "/confirmations", approve("conf-plain"));
    expect(res.status).toBe(200);
    expect(Object.keys(state.calls[0] as Call)).not.toContain("approval");
  });

  it("`approval` sammen med `list` eller `reject` avvises (400), og en verdi som ikke er et objekt rører ingen bekreftelse", async () => {
    for (const body of [{ action: "list", approval: SIGNED }, { action: "list", parameters: { decision: "approve" }, approval: SIGNED }, { action: "decide", parameters: { confirmation_id: "conf-4", decision: "reject" }, approval: SIGNED }]) {
      const res = await post(on, "/confirmations", body);
      expect(res.status).toBe(400);
      expect(res.body["reason"]).toBe("approval_not_applicable");
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const malformed = await post(on, "/confirmations", { ...approve("conf-4"), approval: null });
    expect(malformed.status).toBe(400);
    expect(malformed.body["reason"]).toBe("approval_malformed");
    expect(state.taken).toEqual([]);
    expect(state.calls).toEqual([]);
    // ruten stopper ved 400-svaret: ingen ettersleng som krasjer etter at svaret er sendt
    expect(errors.mock.calls.flat().join(" ")).not.toContain("route_unhandled_error");
    errors.mockRestore();
  });

  it("step-up-rekkefølgen er uendret: uten signert økt nektes godkjenningen av en pengehandling FØR bekreftelsen forbrukes, også med `approval`", async () => {
    state.authStrength = "session";
    const res = await post(on, "/confirmations", { ...approve("conf-money"), approval: SIGNED });
    expect(res.status).toBe(403);
    expect(res.body["error"]).toBe("step_up_required");
    expect(state.taken).toEqual([]);
    expect(state.calls).toEqual([]);
  });
});

describe("inngangen av (flagg AV/observe): som før", () => {
  it("`approval` er et ukjent felt på alle tre rutene, og ingenting kalles eller forbrukes", async () => {
    for (const [path, body] of [["/executive/mutate", mutate], ["/executive/query", query], ["/confirmations", approve("conf-off")]] as const) {
      const res = await post(off, path, { ...body, approval: SIGNED });
      expect(res.status, path).toBe(400);
      expect(res.body["reason"], path).toBe("unknown_field");
    }
    expect(state.calls).toEqual([]);
    expect(state.taken).toEqual([]);
  });

  it("uten `approval` er status og svar identiske med og uten inngangen", async () => {
    for (const [path, body] of [["/executive/mutate", { action: "pause_domain", parameters: {} }], ["/executive/query", { action: "get_connector_status" }], ["/confirmations", approve("conf-plain")]] as const) {
      state.taken.length = 0;
      const withIngress = await post(on, path, body);
      state.taken.length = 0;
      const without = await post(off, path, body);
      expect({ ...without.body }, path).toEqual({ ...withIngress.body });
      expect(without.status, path).toBe(withIngress.status);
      expect(without.status, path).toBe(200);
    }
  });
});
