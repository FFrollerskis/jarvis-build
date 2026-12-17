import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { summarizeCall, turnIsClean } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F6): `turnIsClean` er en POSITIV liste. Kun `owner_action_tier` (handlingsnivået i seg selv) og `restricted_turn` (låst tur) regnes som rene grunner; en ukjent grunn, også en uten prefikset `untrusted_`, gjør turen uren.
 * Tidligere sjekket funksjonen bare at ingen grunn startet med `untrusted_`, så en fremtidig taint-grunn uten prefikset ville blitt regnet som ren (fail-open).
 * Alle grunnstrenger koden setter i dag er gått gjennom: `untrusted_input:<flate>` og `untrusted_output:<verktøy>` (de eneste to `mark()`-stedene), `owner_action_tier` og `restricted_turn` (agentveien),
 * `council_proposal` (rådets forslagsvei) og `owner_finance_action_request` (eierens finansforespørsel). De to siste bærer aldri masseinnholdsvalget, og regnes heller ikke som rene her.
 */
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

describe("F6: turnIsClean er en positiv liste", () => {
  it("ingen grunner, og kun de to kjente rene grunnene, gir ren tur (rekkefølge og gjentakelse spiller ingen rolle)", () => {
    expect(turnIsClean([])).toBe(true);
    expect(turnIsClean(["owner_action_tier"])).toBe(true);
    expect(turnIsClean(["restricted_turn"])).toBe(true);
    expect(turnIsClean(["owner_action_tier", "restricted_turn"])).toBe(true);
    expect(turnIsClean(["restricted_turn", "owner_action_tier", "owner_action_tier"])).toBe(true);
  });

  it("alle ubetrodde grunner koden setter i dag gir uren tur, alene og sammen med rene grunner", () => {
    for (const reason of ["untrusted_input:voice", "untrusted_output:email.read_inbox", "untrusted_output:executive.get_infra_status", "untrusted_output:memory.search"]) {
      expect(turnIsClean([reason]), reason).toBe(false);
      expect(turnIsClean(["owner_action_tier", reason]), reason).toBe(false);
      expect(turnIsClean([reason, "owner_action_tier", "restricted_turn"]), reason).toBe(false);
    }
  });

  it("en ukjent grunn gir ikke ren tur, også uten prefikset `untrusted_` (fail-closed)", () => {
    for (const reason of ["some_future_reason", "tainted", "web_content", "mcp_output", "external", "unknown", "x"]) {
      expect(turnIsClean([reason]), reason).toBe(false);
      expect(turnIsClean(["owner_action_tier", reason]), reason).toBe(false);
      expect(turnIsClean([reason, "restricted_turn"]), reason).toBe(false);
    }
  });

  it("kun nøyaktig samme streng teller: små/store bokstaver, mellomrom, suffiks og tom streng er ikke rene", () => {
    for (const reason of ["OWNER_ACTION_TIER", "Restricted_Turn", " owner_action_tier", "restricted_turn ", "owner_action_tier2", "restricted_turn:x", "owner_action", "restricted", ""]) {
      expect(turnIsClean([reason]), JSON.stringify(reason)).toBe(false);
    }
  });

  it("de to andre grunnene koden bærer (rådsforslag og eierens finansforespørsel) regnes ikke som rene", () => {
    expect(turnIsClean(["council_proposal"])).toBe(false);
    expect(turnIsClean(["owner_finance_action_request"])).toBe(false);
  });

  it("én ukjent grunn blant rene gjør turen uren (hver grunn må være ren, ikke bare noen)", () => {
    expect(turnIsClean(["owner_action_tier", "restricted_turn", "unknown"])).toBe(false);
    expect(turnIsClean(["unknown", "owner_action_tier", "restricted_turn"])).toBe(false);
    expect(turnIsClean(["owner_action_tier", "unknown", "restricted_turn"])).toBe(false);
  });
});

describe("F6: det lagrede sammendraget (dobbeltsjekken i lageret) følger den positive listen", () => {
  const content = "q".repeat(20_000);
  const call = { tool_id: "dropbox", action: "upload_file", parameters: { path: "/p", content } as Record<string, JsonValue> };
  const summary = (reasons: string[], allowBulkDigest: boolean | undefined): Record<string, JsonValue> =>
    summarizeCall(call, reasons, undefined, allowBulkDigest === undefined ? {} : { allowBulkDigest }) as Record<string, JsonValue>;

  it("med alternativet og kun rene grunner: sammendragslinje", () => {
    for (const reasons of [[], ["owner_action_tier"], ["restricted_turn"], ["owner_action_tier", "restricted_turn"]]) {
      const s = summary(reasons, true);
      expect(String(s["detail"]), reasons.join(",")).toContain(`sha256 ${sha(content)}`);
      expect(s["detail_denial"]).toBeUndefined();
    }
  });

  it("med alternativet men en ukjent grunn: strengt kort (detail null, detail_denial satt)", () => {
    for (const reasons of [["owner_action_tier", "some_future_reason"], ["some_future_reason"], ["restricted_turn", "tainted"]]) {
      const s = summary(reasons, true);
      expect(s["detail"], reasons.join(",")).toBeNull();
      expect(s["detail_denial"]).toBe("too_large_for_card");
    }
  });

  it("med alternativet og rådets eller finansforespørselens grunn: strengt kort", () => {
    for (const reasons of [["council_proposal"], ["owner_finance_action_request"], ["owner_action_tier", "council_proposal"]]) {
      const s = summary(reasons, true);
      expect(s["detail"], reasons.join(",")).toBeNull();
      expect(s["detail_denial"]).toBe("too_large_for_card");
    }
  });

  it("uten alternativet (standard) er kortet strengt uansett grunner", () => {
    for (const reasons of [[], ["owner_action_tier"], ["restricted_turn"]]) {
      expect(summary(reasons, undefined)["detail"], reasons.join(",")).toBeNull();
      expect(summary(reasons, false)["detail"], reasons.join(",")).toBeNull();
    }
  });
});
