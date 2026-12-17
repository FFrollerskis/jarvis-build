import { describe, expect, it } from "vitest";
import { z } from "zod";
import { firstWaveTools } from "../src/integrations.ts";
import { ToolManifestViolationError, assertManifestInvariants, buildToolManifest } from "../src/tool-manifest.ts";
import type { ToolDefinition } from "../src/gateway.ts";

/**
 * WP-SECFIX9 T3: `autonomy_bindable` (autonom ACT uten et menneske i løkka) kan KUN erklæres på risikoklasse A og B. Klasse C (utgående/ekstern effekt) og D (kritisk) styres av godkjenning og kan aldri
 * utføres av den autonome identiteten. Invarianten ligger i `assertManifestInvariants` (oppstart + test), ikke i en prompt.
 */
const REASON = "Rent testverktøy uten ekstern effekt, brukes kun til å bevise risikoklasse-vakten.";

const def = (over: Partial<ToolDefinition> & { tool_id: string; action: string }): ToolDefinition => ({
  description: "test", input_schema: z.object({}).strict(), capability_class: "B", scopes: [], reversible: true, rollback_procedure: "angre", idempotent_external: true, timeout_ms: 1000, rate_limit_per_minute: 10,
  credential_ref: "", output_trust: "internal", transport: { invoke: async () => ({}) }, ...over
});

const violationsOf = (d: ToolDefinition): string[] => {
  try {
    assertManifestInvariants(buildToolManifest([d]), { ignoreUnregisteredGrants: true });
    return [];
  } catch (err) {
    if (err instanceof ToolManifestViolationError) return err.violations;
    throw err;
  }
};

describe("T3: autonomy_bindable kun på risikoklasse A og B", () => {
  it("klasse C og klasse D kan aldri erklæres bindbare (egen, tydelig invariantmelding)", () => {
    for (const cls of ["C", "D"] as const) {
      const v = violationsOf(def({ tool_id: "business", action: "create_followup", capability_class: cls, autonomy_bindable: { reason: REASON } }));
      expect(v.join("|"), `klasse ${cls}`).toMatch(/autonomy_bindable er kun tillatt for risikoklasse A eller B/);
    }
  });

  it("klasse A (ren lesing) og klasse B (intern skriving) består fortsatt invarianten", () => {
    expect(violationsOf(def({ tool_id: "business", action: "list_loops", capability_class: "A", autonomy_bindable: { reason: REASON } }))).toEqual([]);
    expect(violationsOf(def({ tool_id: "business", action: "create_followup", capability_class: "B", autonomy_bindable: { reason: REASON } }))).toEqual([]);
  });

  it("uten erklæring påvirker ikke klasse C/D noe (default-deny er uendret, ingen ny invariant uten erklæring)", () => {
    expect(violationsOf(def({ tool_id: "business", action: "create_followup", capability_class: "C" }))).toEqual([]);
  });

  it("effekt «send» på klasse B (telegram.notify via den begrunnede unntakslisten) blokkeres IKKE av den nye invarianten", () => {
    expect(violationsOf(def({ tool_id: "telegram", action: "notify", capability_class: "B", autonomy_bindable: { reason: REASON } }))).toEqual([]);
  });

  it("pinnen: nøyaktig de tre kjente produksjonshandlingene er bindbare, og alle er klasse A/B", () => {
    const bindable = firstWaveTools({}).filter((d) => d.autonomy_bindable !== undefined);
    expect(bindable.map((d) => `${d.tool_id}.${d.action}`).sort()).toEqual(["business.assign_open_loop", "business.create_followup", "telegram.notify"]);
    for (const d of bindable) expect(["A", "B"], `${d.tool_id}.${d.action}`).toContain(d.capability_class);
    assertManifestInvariants(buildToolManifest(bindable), { ignoreUnregisteredGrants: true });
  });
});
