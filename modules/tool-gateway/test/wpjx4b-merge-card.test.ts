import { describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import {
  CHAT_ACT_TIER, MeshToolExecutor, buildToolManifest, chatReadTierMeshTools, createTurnContext, crmMergeToolDefinitions, firstWaveTools,
  type ConfirmationGate, type MeshToolGuards, type ToolGateway
} from "../src/index.ts";

/**
 * WP-JX4b: `MeshToolGuards.describeCard` (kortets tilleggsopplysninger, KUN visning). En feil der stopper aldri kortet: den sies på kortet. En jobbexecutor kaller kroken aldri. Gaten er en fake som
 * registrerer det den får; ingenting utføres.
 */
const defs = firstWaveTools({}, { additionalTools: crmMergeToolDefinitions({ invoke: async () => ({ data: null }) }) });
const manifest = buildToolManifest(defs);
const actMappings = chatReadTierMeshTools(defs, CHAT_ACT_TIER, "act");
const identity = { tenant_id: "tenant-1", person_id: "person-1", memory_space_id: "business", device_id: "dev-1", session_id: "s-1" };
const gateway = { execute: async () => ({ ok: true as const, data: null, output_trust: "internal" as const, deduplicated: false }) } as unknown as ToolGateway;
const ARGUMENTS = { entity_type: "company", source_id: "biz-co-a", target_id: "biz-co-b", source_name: "A", target_name: "B" };

function setup(guards: Partial<MeshToolGuards>) {
  const displays: Array<string | undefined> = [];
  const confirmations: ConfirmationGate = {
    checkAndConsume: async (_call, _who, _reasons, options) => {
      displays.push(options?.display);
      return { ok: false, reason: "confirmation_required", confirmation_id: `conf-${displays.length}` };
    }
  };
  const executor = new MeshToolExecutor(gateway, identity, 20_000, actMappings, createTurnContext("web_chat", "slå sammen de to selskapene"), { manifest, confirmations, ...guards });
  const run = () => executor.execute(
    { tool_call_id: "c-1", tool_name: "business__merge_records", arguments: ARGUMENTS, provider: "scripted", model: "s" },
    { tenant_id: "tenant-1", idempotency_key: "k-1" }
  );
  return { displays, run };
}

describe("kortets tilleggsopplysninger", () => {
  it("vises på kortet (chat og lagret), etter de bundne linjene", async () => {
    const t = setup({ describeCard: async () => "⟦Kilde: prøve⟧" });
    const out = (await t.run()).output as { confirmation_required?: boolean; detail?: string };
    expect(out.confirmation_required).toBe(true);
    expect(out.detail?.endsWith("\n⟦Kilde: prøve⟧")).toBe(true);
    expect(out.detail).toContain("biz-co-a");
    expect(t.displays).toEqual(["⟦Kilde: prøve⟧"]);
  });

  it("en feil i oppslaget stopper aldri kortet: den sies på kortet", async () => {
    const t = setup({ describeCard: async () => { throw new Error("db_nede"); } });
    const out = (await t.run()).output as { confirmation_required?: boolean; detail?: string };
    expect(out.confirmation_required).toBe(true);
    expect(out.detail).toContain("⟦Tilleggsopplysninger kunne ikke hentes⟧");
    expect(out.detail).not.toContain("db_nede");
    expect(t.displays).toEqual(["⟦Tilleggsopplysninger kunne ikke hentes⟧"]);
  });

  it("uten opplysninger er kortet uendret, og en jobbexecutor kaller kroken aldri", async () => {
    const plain = setup({ describeCard: async () => undefined });
    const bare = setup({});
    const detailOf = async (t: ReturnType<typeof setup>) => ((await t.run()).output as { detail?: string }).detail;
    expect(await detailOf(plain)).toBe(await detailOf(bare));
    expect(plain.displays).toEqual([undefined]);

    let called = 0;
    const job = { tenant_id: "tenant-1", allowed_tools: ["business.merge_records"], allowed_memory_spaces: ["business"] } as unknown as JobContract;
    const t = setup({ jobContract: job, describeCard: async () => { called += 1; return "⟦x⟧"; } });
    await t.run();
    // Kortet nås (porten kalles), men kroken gjør det ikke.
    expect(t.displays).toEqual([undefined]);
    expect(called).toBe(0);
  });
});
