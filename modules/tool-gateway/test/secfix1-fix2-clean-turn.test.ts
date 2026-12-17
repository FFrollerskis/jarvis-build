import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { turnIsClean } from "@jarvis/core";
import {
  CHAT_ACT_TIER, COUNCIL_PROPOSAL_TAINT, MeshToolExecutor, RESTRICTED_TURN_REASON, TurnTaint, buildToolManifest, chatReadTierMeshTools, createTurnContext, firstWaveTools,
  type ConfirmationGate, type ToolGateway, type TurnContext
} from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F6): `cleanTurn` i agentveien (`MeshToolExecutor`) har to ledd som hver for seg må holde: turen må ikke være tainted (`turn.taint.tainted`), og grunnlistene som bekreftelsen bygges med må alle være rene (`turnIsClean`).
 * Med den ekte `TurnTaint` følger de to hverandre (tainted = minst én grunn), så ingen av leddene kan ses alene. Testene bruker derfor underklasser der de to signalene er uenige, noe den ekte klassen ikke kan komme til:
 * den gir at hvert ledd er et eget forsvar. Gaten er en fake som registrerer det den får; ingenting utføres før eieren har godkjent.
 */
const defs = firstWaveTools({});
const manifest = buildToolManifest(defs);
const actMappings = chatReadTierMeshTools(defs, CHAT_ACT_TIER, "act");
const identity = { tenant_id: "tenant-1", person_id: "person-1", memory_space_id: "personal", device_id: "dev-1", session_id: "s-1" };
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const big = `Første linje.\n${"data ".repeat(20_000)}`;

/** `tainted` er sann uten at noen grunn er satt. */
class TaintedWithoutReasons extends TurnTaint {
  override get tainted(): boolean { return true; }
}
/** `tainted` er usann, men grunnlisten har en grunn som ikke er rene. */
class ReasonsWithoutTainted extends TurnTaint {
  private readonly extra: string[];
  constructor(extra: string[]) {
    super();
    this.extra = extra;
  }
  override get tainted(): boolean { return false; }
  override get reasons(): string[] { return [...this.extra]; }
}

function setup(taint: TurnTaint, extra: Partial<TurnContext> = {}) {
  const gateway = { execute: async () => ({ ok: true as const, data: { sent: true }, output_trust: "internal" as const, deduplicated: false }) } as unknown as ToolGateway;
  const checks: Array<{ parameters: Record<string, JsonValue>; reasons: string[]; options: { allowBulkDigest?: boolean } | undefined }> = [];
  const confirmations: ConfirmationGate = {
    checkAndConsume: async (call, _who, reasons, options) => {
      checks.push({ parameters: call.parameters, reasons, options });
      return { ok: false, reason: "confirmation_required", confirmation_id: `conf-${checks.length}` };
    }
  };
  const turn: TurnContext = { ...createTurnContext("web_chat", "lagre filen"), taint, ...extra };
  const executor = new MeshToolExecutor(gateway, identity, 20_000, actMappings, turn, { manifest, confirmations });
  const upload = (content: string) => executor.execute(
    { tool_call_id: `c-${Math.random()}`, tool_name: "dropbox__upload_file", arguments: { path: "/ut/fil.txt", content }, provider: "scripted", model: "s" },
    { tenant_id: "tenant-1", idempotency_key: `k-${Math.random()}` }
  );
  return { checks, upload };
}

describe("F6: grunnstrengene som utføreren selv setter er kjent av den positive listen", () => {
  it("`restricted_turn` er ren, og de andre kjente grunnene som ikke er rene er det ikke", () => {
    expect(RESTRICTED_TURN_REASON).toBe("restricted_turn");
    expect(turnIsClean([RESTRICTED_TURN_REASON])).toBe(true);
    expect(turnIsClean([COUNCIL_PROPOSAL_TAINT])).toBe(false);
    expect(turnIsClean(["untrusted_input:voice"])).toBe(false);
    expect(turnIsClean(["untrusted_output:email.read_inbox"])).toBe(false);
  });
});

describe("F6: en ren tur gir fortsatt sammendragslinjen (kontroll)", () => {
  it("ekte `TurnTaint` uten grunner: handlingsnivået alene er en ren grunn, og porten får alternativet PÅ", async () => {
    const t = setup(new TurnTaint());
    const out = (await t.upload(big)).output as { confirmation_required?: boolean; detail?: string };
    expect(out.confirmation_required).toBe(true);
    expect(out.detail).toContain(`sha256 ${sha(big)}`);
    expect(t.checks).toHaveLength(1);
    expect(t.checks[0]!.reasons).toEqual(["owner_action_tier"]);
    expect(t.checks[0]!.options).toEqual({ allowBulkDigest: true });
  });

  it("en låst tur (`restricted_turn`) er også ren: grunnene har begge, og porten får alternativet PÅ", async () => {
    const t = setup(new TurnTaint(), { restricted: true });
    const out = (await t.upload(big)).output as { confirmation_required?: boolean; detail?: string };
    expect(out.detail).toContain(`sha256 ${sha(big)}`);
    expect(t.checks[0]!.reasons).toEqual(["owner_action_tier", "restricted_turn"]);
    expect(t.checks[0]!.options).toEqual({ allowBulkDigest: true });
  });
});

describe("F6: leddet `taint.tainted` står for seg selv", () => {
  it("tainted uten noen grunn: stort innhold avvises med taint-teksten, ingen bekreftelse opprettes", async () => {
    const t = setup(new TaintedWithoutReasons());
    const res = await t.upload(big);
    expect(res.success).toBe(false);
    expect(res.error_category).toBe("CONFIRMATION_TOO_LARGE_FOR_CARD");
    expect((res.output as { message?: string }).message).toMatch(/ubetrodd innhold/i);
    expect(t.checks).toEqual([]);
  });

  it("tainted uten noen grunn: et lite kall får det strenge kortet, og porten får alternativet AV", async () => {
    const t = setup(new TaintedWithoutReasons());
    const out = (await t.upload("kort")).output as { confirmation_required?: boolean; detail?: string };
    expect(out.confirmation_required).toBe(true);
    expect(out.detail).toBe("content: kort\npath: /ut/fil.txt");
    expect(t.checks[0]!.reasons).toEqual(["owner_action_tier"]);
    expect(t.checks[0]!.options).toEqual({ allowBulkDigest: false });
  });
});

describe("F6: leddet `turnIsClean(reasons)` står for seg selv", () => {
  it("en ukjent grunn i grunnlisten uten at tainted er sann: stort innhold avvises, og porten kalles aldri", async () => {
    const t = setup(new ReasonsWithoutTainted(["some_future_reason"]));
    const res = await t.upload(big);
    expect(res.success).toBe(false);
    expect(res.error_category).toBe("CONFIRMATION_TOO_LARGE_FOR_CARD");
    expect(t.checks).toEqual([]);
  });

  it("samme med et lite kall: det strenge kortet, porten får alternativet AV, og grunnene er med som de er", async () => {
    const t = setup(new ReasonsWithoutTainted(["some_future_reason"]));
    const out = (await t.upload("kort")).output as { confirmation_required?: boolean };
    expect(out.confirmation_required).toBe(true);
    expect(t.checks[0]!.reasons).toEqual(["some_future_reason", "owner_action_tier"]);
    expect(t.checks[0]!.options).toEqual({ allowBulkDigest: false });
  });

  it("en ukjent grunn satt med `mark()` (den ekte klassen) er uren: begge ledd holder", async () => {
    const taint = new TurnTaint();
    taint.mark("some_future_reason");
    const t = setup(taint);
    const res = await t.upload(big);
    expect(res.error_category).toBe("CONFIRMATION_TOO_LARGE_FOR_CARD");
    expect(t.checks).toEqual([]);
  });
});
