import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import {
  handleKnowledgeGapRoute, KNOWLEDGE_GAP_DISMISS_PATH, KNOWLEDGE_GAPS_PATH, type KnowledgeGapApiDeps, type KnowledgeGapRouteHelpers
} from "../src/knowledge-gap-routes.ts";

/**
 * WP-JX7a: eierrutene uten database. Rekkefølgen er fast: grant/kropp -> kun den suverene eieren -> step-up (kun avvisning) -> felt -> tjenesten. Tjenesten kalles aldri når et ledd nekter.
 */
const identity = { tenant_id: "tenant-x", person_id: "person-x", session_id: "session-x" } as unknown as IdentityContext;
const GAP_ID = `gap_${"0".repeat(32)}`;

interface Scenario {
  body?: Record<string, unknown> | null;
  owner?: boolean;
  stepUp?: string;
  dismiss?: { dismissed: true } | { dismissed: false; reason: "not_found" | "already_closed" };
}

async function call(path: string, scenario: Scenario = {}) {
  const calls: unknown[][] = [];
  const sent: Array<{ status: number; body: unknown; headers: Record<string, string> | undefined }> = [];
  const deps: KnowledgeGapApiDeps = {
    list: async (tenantId, filter) => {
      calls.push(["list", tenantId, filter]);
      return [];
    },
    dismiss: async (tenantId, gapId, actor) => {
      calls.push(["dismiss", tenantId, gapId, actor]);
      return scenario.dismiss ?? { dismissed: true };
    }
  };
  const helpers: KnowledgeGapRouteHelpers = {
    authed: async () => (scenario.body === null ? null : { identity, body: scenario.body ?? {} }),
    requireOwner: async () => {
      if (scenario.owner !== false) return true;
      sent.push({ status: 403, body: { error: "owner_required" }, headers: undefined });
      return false;
    },
    stepUp: () => scenario.stepUp,
    json: (status, body, headers) => { sent.push({ status, body, headers }); },
    requestId: () => "req-x"
  };
  const request = Object.assign(Readable.from([]), { method: "POST" }) as unknown as IncomingMessage;
  const handled = await handleKnowledgeGapRoute(request, path, deps, helpers);
  return { handled, calls, sent };
}

describe("WP-JX7a eierruter", () => {
  it("andre stier og metoder håndteres ikke", async () => {
    expect((await call("/owner/knowledge-gaps/annet")).handled).toBe(false);
    const get = Object.assign(Readable.from([]), { method: "GET" }) as unknown as IncomingMessage;
    expect(await handleKnowledgeGapRoute(get, KNOWLEDGE_GAPS_PATH, {} as KnowledgeGapApiDeps, {} as KnowledgeGapRouteHelpers)).toBe(false);
  });

  it("avslag på grant, eier eller step-up kaller aldri tjenesten", async () => {
    for (const path of [KNOWLEDGE_GAPS_PATH, KNOWLEDGE_GAP_DISMISS_PATH]) {
      const noGrant = await call(path, { body: null });
      expect({ handled: noGrant.handled, calls: noGrant.calls }, path).toEqual({ handled: true, calls: [] });
      const notOwner = await call(path, { owner: false, body: { gap_id: GAP_ID } });
      expect(notOwner.calls, path).toEqual([]);
      expect(notOwner.sent, path).toHaveLength(1);
    }
    const noStepUp = await call(KNOWLEDGE_GAP_DISMISS_PATH, { stepUp: "channel_not_allowed", body: { gap_id: GAP_ID } });
    expect(noStepUp.calls).toEqual([]);
    expect(noStepUp.sent).toEqual([{ status: 403, body: { error: "step_up_required", reason: "channel_not_allowed", request_id: "req-x" }, headers: { "cache-control": "no-store" } }]);
    // Listen krever ikke step-up.
    expect((await call(KNOWLEDGE_GAPS_PATH, { stepUp: "channel_not_allowed" })).calls).toHaveLength(1);
  });

  it("feltene valideres før tjenesten: statusfilter, grense og gap_id", async () => {
    for (const [body, reason] of [[{ status: "alle" }, "status"], [{ limit: 0 }, "limit"]] as const) {
      const bad = await call(KNOWLEDGE_GAPS_PATH, { body });
      expect(bad.calls).toEqual([]);
      expect(bad.sent[0]).toMatchObject({ status: 400, body: { error: "malformed_request", reason } });
    }
    for (const gapId of [undefined, 1, "gap_x", `${GAP_ID}0`]) {
      const bad = await call(KNOWLEDGE_GAP_DISMISS_PATH, { body: { gap_id: gapId } });
      expect(bad.calls, String(gapId)).toEqual([]);
      expect(bad.sent[0], String(gapId)).toMatchObject({ status: 400, body: { reason: "gap_id" } });
    }
  });

  it("tenant og aktør kommer kun fra grantet, og svarene er no-store", async () => {
    const list = await call(KNOWLEDGE_GAPS_PATH, { body: { status: "open", limit: 5 } });
    expect(list.calls).toEqual([["list", "tenant-x", { status: "open", limit: 5 }]]);
    expect(list.sent).toEqual([{ status: 200, body: { ok: true, data: { gaps: [] } }, headers: { "cache-control": "no-store" } }]);
    const dismissed = await call(KNOWLEDGE_GAP_DISMISS_PATH, { body: { gap_id: GAP_ID } });
    expect(dismissed.calls).toEqual([["dismiss", "tenant-x", GAP_ID, { person_id: "person-x", session_id: "session-x" }]]);
    expect(dismissed.sent).toEqual([{ status: 200, body: { ok: true, data: { dismissed: true } }, headers: { "cache-control": "no-store" } }]);
  });

  it("ukjent hull gir 404, allerede lukket gir 409", async () => {
    for (const [reason, status] of [["not_found", 404], ["already_closed", 409]] as const) {
      const result = await call(KNOWLEDGE_GAP_DISMISS_PATH, { body: { gap_id: GAP_ID }, dismiss: { dismissed: false, reason } });
      expect(result.sent[0]).toMatchObject({ status, body: { error: reason } });
    }
  });
});
