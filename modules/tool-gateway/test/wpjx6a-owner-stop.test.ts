import { describe, expect, it } from "vitest";
import { actionOwnerStop, ownerStopDenial, ownerStopTargets, type OwnerStopSnapshot } from "../src/owner-stop.ts";

/** WP-JX6a: den rene stoppregelen gatewayen og statuslesingene deler. Eierkontrollene må alltid nås, ellers kan en frys ikke oppheves. */
const definition = { connector_ids_for: () => ["github"] };
const everything: OwnerStopSnapshot = { frozen: new Set(["owner_controls", "github"]), revoked: new Set() };

describe("WP-JX6a: owner_controls kan aldri fryses ut", () => {
  it("verken på verktøynavnet eller gjennom en credential-referanse som peker på en frosset tilkobling", () => {
    const targets = ownerStopTargets("owner_controls", definition, "JARVIS_GITHUB_TOKEN", false);
    expect(targets).toEqual({ tool: [], connector: [], revocationRef: "JARVIS_GITHUB_TOKEN" });
    expect(ownerStopDenial(targets, everything)).toBeNull();
    expect(actionOwnerStop({ tool_id: "owner_controls", action: "unfreeze_connector", credential_ref: "JARVIS_GITHUB_TOKEN", ...definition }, everything)).toBeNull();
  });

  it("kontroll: samme referanse og samme frys nekter et annet verktøy", () => {
    const targets = ownerStopTargets("github", definition, "JARVIS_GITHUB_TOKEN", false);
    expect(targets).toEqual({ tool: ["github"], connector: ["github"], revocationRef: "JARVIS_GITHUB_TOKEN" });
    expect(ownerStopDenial(targets, everything)).toBe("connector_frozen");
  });
});
