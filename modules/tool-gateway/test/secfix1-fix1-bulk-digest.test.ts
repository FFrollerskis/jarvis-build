import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS } from "@jarvis/core";
import {
  CHAT_ACT_TIER, MeshToolExecutor, buildToolManifest, chatReadTierMeshTools, createTurnContext, firstWaveTools,
  type ConfirmationGate, type MeshToolMapping, type ToolGateway
} from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F9): masseinnhold (filinnhold) vises som sammendragslinje i agentveien KUN i en REN tur. I en tur med ubetrodd innhold avvises et for stort innholdsfelt med `CONFIRMATION_TOO_LARGE_FOR_CARD` og en tekst
 * som sier hvorfor. Bekreftelsesporten er en fake som registrerer hva den får (inkludert alternativet); ingenting utføres før eieren har godkjent.
 */
const defs = firstWaveTools({});
const manifest = buildToolManifest(defs);
const actMappings = chatReadTierMeshTools(defs, CHAT_ACT_TIER, "act");
const identity = { tenant_id: "tenant-1", person_id: "person-1", memory_space_id: "personal", device_id: "dev-1", session_id: "s-1" };
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const READ_MAILBOX: MeshToolMapping = {
  def: { name: "read_recent_email", description: "x", input_schema: { type: "object", properties: {}, required: [], additionalProperties: false } },
  tool_id: "email", action: "read_inbox", parameters: () => ({ max: 10 })
};

function setup() {
  const executed: Array<{ tool_id: string; action: string }> = [];
  const gateway = {
    execute: async (req: { tool_id: string; action: string }) => {
      executed.push({ tool_id: req.tool_id, action: req.action });
      const read = req.tool_id === "email" && req.action === "read_inbox";
      return { ok: true as const, data: read ? [{ from: "ekstern@example.test", body: "tekst" }] : { sent: true }, output_trust: read ? ("untrusted" as const) : ("internal" as const), deduplicated: false };
    }
  } as unknown as ToolGateway;
  const checks: Array<{ tool_id: string; parameters: Record<string, JsonValue>; reasons: string[]; options: { allowBulkDigest?: boolean } | undefined }> = [];
  const confirmations: ConfirmationGate = {
    checkAndConsume: async (call, _who, reasons, options) => {
      checks.push({ tool_id: call.tool_id, parameters: call.parameters, reasons, options });
      return { ok: false, reason: "confirmation_required", confirmation_id: `conf-${checks.length}` };
    }
  };
  const turn = createTurnContext("web_chat", "lagre filen");
  const executor = new MeshToolExecutor(gateway, identity, 20_000, [READ_MAILBOX, ...actMappings], turn, { manifest, confirmations });
  const call = (name: string, args: Record<string, unknown>) => ({ tool_call_id: `c-${Math.random()}`, tool_name: name, arguments: args, provider: "scripted", model: "s" });
  const ctx = () => ({ tenant_id: "tenant-1", idempotency_key: `k-${Math.random()}` });
  return { executor, executed, checks, call, ctx };
}

const big = `Første linje.\n${"data ".repeat(20_000)}`;
const longMessage = "x".repeat(BOUND_DETAIL_MAX_CHARS + 2000);

describe("F9 (agentveien): masseinnhold i en ren tur", () => {
  it("dropbox.upload_file med stort innhold gir et kort med sammendragslinjen, og porten får alternativet PÅ", async () => {
    const t = setup();
    const res = await t.executor.execute(t.call("dropbox__upload_file", { path: "/ut/fil.txt", content: big }), t.ctx());
    const out = res.output as { confirmation_required?: boolean; detail?: string };
    expect(out.confirmation_required).toBe(true);
    expect(out.detail).toContain(`sha256 ${sha(big)}`);
    expect(out.detail).toContain("RESTEN VISES IKKE PÅ KORTET");
    expect(out.detail).toContain("path: /ut/fil.txt");
    expect(t.checks).toHaveLength(1);
    expect(t.checks[0]!.options).toEqual({ allowBulkDigest: true });
    expect(t.checks[0]!.parameters["content"]).toBe(big); // det som bindes er hele innholdet
    expect(t.executed.filter((e) => e.tool_id === "dropbox")).toEqual([]);
  });

  it("et vanlig lite kall bruker det strenge kortet som før", async () => {
    const t = setup();
    const res = await t.executor.execute(t.call("dropbox__upload_file", { path: "/ut/fil.txt", content: "kort" }), t.ctx());
    expect((res.output as { detail?: string }).detail).toBe("content: kort\npath: /ut/fil.txt");
  });

  it("en lang MELDING avvises også i en ren tur (meldingsfelt kan aldri få sammendrag)", async () => {
    const t = setup();
    const res = await t.executor.execute(t.call("slack__notify", { channel: "#ops", message: longMessage }), t.ctx());
    expect(res.success).toBe(false);
    expect(res.error_category).toBe("CONFIRMATION_TOO_LARGE_FOR_CARD");
    expect(t.checks).toEqual([]);
  });
});

describe("F9 (agentveien): masseinnhold i en tur med ubetrodd innhold avvises", () => {
  it("etter en lesing av innboksen: samme kall avvises med egen kode og en tekst som sier hvorfor; ingen bekreftelse opprettes", async () => {
    const t = setup();
    expect((await t.executor.execute(t.call("read_recent_email", {}), t.ctx())).trust).toBe("untrusted");
    const res = await t.executor.execute(t.call("dropbox__upload_file", { path: "/ut/fil.txt", content: big }), t.ctx());
    expect(res.success).toBe(false);
    expect(res.error_category).toBe("CONFIRMATION_TOO_LARGE_FOR_CARD");
    expect((res.output as { message?: string }).message).toMatch(/ubetrodd innhold/i);
    expect(t.checks).toEqual([]);
    expect(t.executed.filter((e) => e.tool_id === "dropbox")).toEqual([]);
  });

  it("et lite kall i en tainted tur får fortsatt et kort, og porten får alternativet AV", async () => {
    const t = setup();
    await t.executor.execute(t.call("read_recent_email", {}), t.ctx());
    const res = await t.executor.execute(t.call("dropbox__upload_file", { path: "/ut/fil.txt", content: "kort" }), t.ctx());
    expect((res.output as { confirmation_required?: boolean }).confirmation_required).toBe(true);
    expect(t.checks[0]!.options).toEqual({ allowBulkDigest: false });
  });

  it("en lang melding i en tainted tur har den vanlige teksten (ikke taint-teksten)", async () => {
    const t = setup();
    await t.executor.execute(t.call("read_recent_email", {}), t.ctx());
    const res = await t.executor.execute(t.call("slack__notify", { channel: "#ops", message: longMessage }), t.ctx());
    expect(res.error_category).toBe("CONFIRMATION_TOO_LARGE_FOR_CARD");
    expect((res.output as { message?: string }).message).not.toMatch(/ubetrodd innhold/i);
  });
});
