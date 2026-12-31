import { describe, expect, it } from "vitest";
import { EDGE_BASES, INCIDENT_EDGE_KINDS } from "@jarvis/contracts";
import { dependsOn, deployedAfter, recurredAs, repairedBy, retryOf, type EdgeDraft } from "../src/edges.ts";

/**
 * WP-DX3a: de rene kantutledningene. En kant er en PEKER med en oppgitt grunn, aldri bevis for årsak: alle er `PROVISIONAL`, og en utrygg referanse gir INGEN kant
 * (aldri en avkortet eller omskrevet referanse).
 */
const INC = "inc-11111111-2222-3333-4444-555555555555";
const OTHER = "inc-66666666-7777-8888-9999-aaaaaaaaaaaa";

const all = (): EdgeDraft[] => [
  deployedAfter(INC, "dep-1")!, dependsOn(INC, "coolify")!, repairedBy(INC, "task-1")!, retryOf(INC, "exec-1")!, recurredAs(INC, OTHER)!
];

describe("kantutledningene", () => {
  it("hver kant har slag, mål og grunn fra de lukkede vokabularene, og ingen er VERIFIED", () => {
    expect(all().map((e) => [e.kind, e.to_kind, e.basis, e.truth])).toEqual([
      ["deployed_after", "deployment", "time_window_correlation", "PROVISIONAL"],
      ["depends_on", "component", "same_dependency", "PROVISIONAL"],
      ["repaired_by", "repair_task", "fk_reference", "PROVISIONAL"],
      ["retry_of", "infra_execution", "fk_reference", "PROVISIONAL"],
      ["recurred_as", "incident", "same_fingerprint", "PROVISIONAL"]
    ]);
    for (const e of all()) {
      expect(INCIDENT_EDGE_KINDS).toContain(e.kind);
      expect(EDGE_BASES).toContain(e.basis);
      expect(e.from_incident_id).toBe(INC);
    }
    // Kun hendelsesmål har `to_incident_id`, og da er den lik referansen.
    expect(all().map((e) => e.to_incident_id)).toEqual([null, null, null, null, OTHER]);
    expect(recurredAs(INC, OTHER)).toMatchObject({ from_incident_id: INC, to_ref: OTHER });
  });

  it("uten kilde: ingen kant", () => {
    expect(deployedAfter(INC, null)).toBeNull();
    expect(dependsOn(INC, null)).toBeNull();
  });

  it("en hendelse kan aldri kalles en gjentakelse av seg selv", () => {
    expect(recurredAs(INC, INC)).toBeNull();
  });

  it("en utrygg referanse (tom, mellomrom, linjeskift, for lang, token-lignende løp) gir ingen kant", () => {
    const token = "a1b2c3d4e5".repeat(3);
    for (const bad of ["", "med mellomrom", "a\nb", "x/".repeat(101), token, `task-${token}`, "-ledende"]) {
      expect(repairedBy(INC, bad), JSON.stringify(bad)).toBeNull();
      expect(retryOf(INC, bad), JSON.stringify(bad)).toBeNull();
      expect(dependsOn(INC, bad), JSON.stringify(bad)).toBeNull();
      expect(deployedAfter(INC, bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
