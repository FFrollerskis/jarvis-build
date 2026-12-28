import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import {
  CHAT_ACT_TIER, MeshToolExecutor, buildToolManifest, chatReadTierMeshTools, createTurnContext, firstWaveTools,
  type ConfirmationGate, type ToolGateway
} from "../src/index.ts";
import { CouncilProposalGate, type CouncilConfirmationGate } from "../src/council-proposal-gate.ts";
import { resolveModelToolSurface } from "../src/model-tool-surface.ts";
import { asShownOnCard } from "../src/read-egress.ts";

/**
 * WP-SECFIX31: kan kortet ikke vise hvem handlingen går til, legges ingen bekreftelse frem; og et utgående oppslag sender bare det kortet kan vise i sin helhet.
 * Fixturene bygges ved kjøring (ingen hemmelighetslignende literal i kilden).
 */
const defs = firstWaveTools({});
const manifest = buildToolManifest(defs);
const actMappings = chatReadTierMeshTools(defs, CHAT_ACT_TIER, "act");
const identity = { tenant_id: "tenant-1", person_id: "person-1", memory_space_id: "personal", device_id: "dev-1", session_id: "s-1" };

function setup() {
  const executed: string[] = [];
  const gateway = {
    execute: async (req: { tool_id: string; action: string }) => {
      executed.push(`${req.tool_id}.${req.action}`);
      return { ok: true as const, data: { sent: true }, output_trust: "internal" as const, deduplicated: false };
    }
  } as unknown as ToolGateway;
  const checks: Array<Record<string, JsonValue>> = [];
  const confirmations: ConfirmationGate = {
    checkAndConsume: async (call) => {
      checks.push(call.parameters);
      return { ok: false, reason: "confirmation_required", confirmation_id: "conf-1" };
    }
  };
  const executor = new MeshToolExecutor(gateway, identity, 20_000, actMappings, createTurnContext("web_chat", "send det"), { manifest, confirmations });
  const send = (channel: string) =>
    executor.execute({ tool_call_id: "c-1", tool_name: "slack__notify", arguments: { channel, message: "hei" }, provider: "scripted", model: "s" }, { tenant_id: "tenant-1", idempotency_key: "k-1" });
  return { send, checks, executed };
}

describe("mottakeren må kunne vises", () => {
  it("en kanal der noe må skjules gir egen kode: ingen bekreftelse og ingenting sendt", async () => {
    const t = setup();
    const res = await t.send(`gh${"p_"}${"Zq7Rk2Wm9".repeat(4)}`);
    expect(res.success).toBe(false);
    expect(res.error_category).toBe("CONFIRMATION_RECIPIENT_HIDDEN");
    expect((res.output as { message: string }).message).toContain("mottaker");
    expect(t.checks).toEqual([]);
    expect(t.executed).toEqual([]);
  });

  it("en vanlig kanal får kort som før", async () => {
    const t = setup();
    const res = await t.send("#ops");
    expect(res.error_category).toBe("CONFIRMATION_REQUIRED");
    expect((res.output as { detail: string }).detail).toBe("Mottaker (channel): #ops\nmessage: hei");
  });
});

describe("rådets forslag til en mottaker", () => {
  const surface = resolveModelToolSurface({ list: () => defs } as unknown as ToolGateway, { onlyRegistered: true, includeChatActTier: true });
  const entry = manifest.get("slack.notify")!;

  const submit = async (channel: string) => {
    const proposed: unknown[] = [];
    const confirmations: CouncilConfirmationGate = {
      propose: async (call) => {
        proposed.push(call);
        return { ok: true, confirmation_id: "c-1", reused: false, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() };
      }
    };
    const gate = new CouncilProposalGate({ mappings: surface, manifest, definitions: defs, confirmations });
    const result = await gate.submit({ tenant_id: "tenant-1", person_id: "person-1", memory_space_id: "personal", device_id: "dev-1", session_id: "s-1" }, "web_chat", {
      council_id: "council-1", proposal_id: "cprop-1", action: { tool: "slack__notify", arguments: { channel, message: "hei" } }, expected_effect: "Sende en melding.",
      safety: { risk: entry.risk, effect: entry.effect }, consensus_status: "MAJORITY", supporting_models: ["anthropic"], dissenting_models: [], confidence: 70, risk_summary: "lav risiko"
    });
    return { result, proposed };
  };

  it("legges ikke frem når noe i mottakeren måtte skjules", async () => {
    const { result, proposed } = await submit(`gh${"p_"}${"Zq7Rk2Wm9".repeat(4)}`);
    expect(result).toEqual({ ok: false, reason: "invalid_parameters", detail: "recipient_hidden" });
    expect(proposed).toEqual([]);
  });

  it("en vanlig kanal legges frem", async () => {
    const { result, proposed } = await submit("#ops");
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(proposed).toHaveLength(1);
  });
});

describe("oppslaget sender bare det kortet kan vise", () => {
  const deep = (levels: number): JsonValue => (levels === 0 ? "x" : { a: deep(levels - 1) });

  it("vanlig tekst renses som før", () => {
    expect(asShownOnCard({ query: "alfa  (beta)" })).toEqual({ query: "alfa beta" });
  });

  it.each([
    ["for stort til kortet", { query: "ord ".repeat(3000) }],
    ["for mange felt til kortet", Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`felt_${i}`, "verdi verdi"]))],
    ["for dypt til kortet", { query: "alfa", extra: deep(14) }]
  ])("%s: ingenting sendes", (_what, parameters) => {
    expect(asShownOnCard(parameters as Record<string, JsonValue>)).toBeUndefined();
  });
});
