import { describe, expect, it } from "vitest";
import {
  CI_PHASES,
  CI_PHASE_IDS,
  ciPhaseClosure,
  ciPhaseClosureOver,
  ciPhaseDef,
  ciPhaseReadiness,
  type CiPhaseDef,
  type CiPhaseId,
  type CiPhaseReadiness
} from "../src/learning-phases.ts";

/**
 * WP-CI0 K6 (rene deler): fase- og portvakten for læringslaget (CI-0..CI-11). `ciPhaseReadiness` svarer ALLTID `activation_decision: false`: den kan bare si «klar for eierens beslutning» og liste det som mangler.
 * Repo-vakten (programindeks, porter, komponenter, flagg) ligger i `modules/core/test/wpci0-phases.test.ts`.
 */
const PASS_ALL = (): Record<string, string> => Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`G${String(i + 1).padStart(2, "0")}`, "PASS"]));
const MATCH_ALL = (): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  for (const p of CI_PHASES) for (const r of p.required_components) out[r.component_id] = true;
  // Fiks-runde 1 (L6): også fasenes EGNE ci.*-komponenter må ha et fingeravtrykk som stemmer.
  for (const p of CI_PHASES) for (const own of p.components) out[own] = true;
  return out;
};
/** Fasene som har en bygger (en ci.*-komponent): bare de kan være klare. CI-7 og CI-11 har ingen. */
const BUILT = (): CiPhaseId[] => CI_PHASES.filter((p) => p.components.length > 0).map((p) => p.id);
const EMPTY_CLOSURE = { phases: [], gates: [], components: [], own_components: [], own_gates: [], unbuilt_phases: [] };
const ready = (phase: string, gates: unknown = PASS_ALL(), fp: unknown = MATCH_ALL()): CiPhaseReadiness => ciPhaseReadiness(phase, gates, fp);

describe("CI_PHASES: tabellen", () => {
  it("har de tolv fasene CI-0..CI-11 i rekkefølge, unike, frosset", () => {
    expect([...CI_PHASE_IDS]).toEqual(["CI-0", "CI-1", "CI-2", "CI-3", "CI-4", "CI-5", "CI-6", "CI-7", "CI-8", "CI-9", "CI-10", "CI-11"]);
    expect(CI_PHASES.map((p) => p.id)).toEqual([...CI_PHASE_IDS]);
    expect(Object.isFrozen(CI_PHASES)).toBe(true);
    for (const p of CI_PHASES) {
      expect(Object.isFrozen(p), p.id).toBe(true);
      for (const list of [p.components, p.requires_phases, p.required_gates, p.required_components]) expect(Object.isFrozen(list), p.id).toBe(true);
      expect(p.title_no.length, p.id).toBeGreaterThan(3);
    }
    expect(() => (CI_PHASES as unknown as unknown[]).push({})).toThrow(TypeError);
  });

  it("hver fase krever minst én oppstrøms-port, og portene er G01-G17 (aldri G09: den porten er læringslagets EGEN)", () => {
    for (const p of CI_PHASES) {
      expect(p.required_gates.length, p.id).toBeGreaterThan(0);
      expect([...p.required_gates], p.id).toEqual([...new Set(p.required_gates)].sort());
      for (const g of p.required_gates) {
        expect(g, `${p.id} ${g}`).toMatch(/^G(?:0[1-9]|1[0-7])$/);
        expect(g, `${p.id}: en fase kan ikke kreve sin egen port`).not.toBe("G09");
      }
    }
  });

  it("L6: own_gate er G09 for fasene som bygges av en komponent bundet til læringslagets egen port, og null for CI-0 (ci.contracts er ikke bundet) og for CI-7 og CI-11 (ingen komponent); en fase krever aldri sin egen port", () => {
    expect(Object.fromEntries(CI_PHASES.map((p) => [p.id, p.own_gate]))).toEqual({
      "CI-0": null,
      "CI-1": "G09",
      "CI-2": "G09",
      "CI-3": "G09",
      "CI-4": "G09",
      "CI-5": "G09",
      "CI-6": "G09",
      "CI-7": null,
      "CI-8": "G09",
      "CI-9": "G09",
      "CI-10": "G09",
      "CI-11": null
    });
    for (const p of CI_PHASES) {
      expect(p.required_gates, p.id).not.toContain("G09");
      expect(p.own_gate !== null, p.id).toBe(p.components.length > 0 && p.id !== "CI-0");
    }
  });

  it("forutgående faser peker bakover (ingen sykel, ingen peker på seg selv eller en senere fase) og alle faser er nådd fra CI-0", () => {
    for (const [index, p] of CI_PHASES.entries()) {
      for (const r of p.requires_phases) {
        const at = CI_PHASE_IDS.indexOf(r);
        expect(at, `${p.id} -> ${r}`).toBeGreaterThanOrEqual(0);
        expect(at, `${p.id} -> ${r} peker ikke bakover`).toBeLessThan(index);
      }
      if (p.id !== "CI-0") expect(ciPhaseClosure(p.id).phases, p.id).toContain("CI-0");
    }
    expect(ciPhaseDef("CI-0")?.requires_phases).toEqual([]);
  });

  it("komponentene er unike per fase, kontraktversjonene er semver, og kun ci.*-komponenter bygger en fase", () => {
    for (const p of CI_PHASES) {
      const ids = p.required_components.map((c) => c.component_id);
      expect(ids, p.id).toEqual([...new Set(ids)].sort());
      for (const c of p.required_components) {
        expect(c.component_id, p.id).toMatch(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/);
        expect(c.min_contract_version, `${p.id} ${c.component_id}`).toMatch(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
        expect(c.component_id.startsWith("ci."), `${p.id}: en fase avhenger ikke av læringslagets egne komponenter som oppstrøms`).toBe(false);
      }
      for (const c of p.components) expect(c, p.id).toMatch(/^ci\./);
    }
    expect(CI_PHASES.filter((p) => p.components.length === 0).map((p) => p.id)).toEqual(["CI-7", "CI-11"]);
  });

  it("maksimal atferd per fase: kun CI-7 kan en dag påvirke atferd (data-/kontekstnivå, krever eierbeslutning); ingen fase kan endre kode, prompt eller policy", () => {
    for (const p of CI_PHASES) {
      expect(["none", "passive", "sandbox_only", "evidence_only", "simulation_only", "data_context_live"], p.id).toContain(p.max_behavior);
      expect(p.live_requires_owner_decision, p.id).toBe(p.max_behavior === "data_context_live");
    }
    expect(CI_PHASES.filter((p) => p.max_behavior === "data_context_live").map((p) => p.id)).toEqual(["CI-7"]);
    expect(ciPhaseDef("CI-0")?.max_behavior).toBe("none");
    expect(ciPhaseDef("CI-5")?.max_behavior).toBe("sandbox_only");
    expect(ciPhaseDef("CI-11")?.max_behavior).toBe("simulation_only");
  });

  it("oppslag og lukking: Map-oppslag, transitivt, deterministisk, sortert", () => {
    expect(ciPhaseDef("CI-6")?.id).toBe("CI-6");
    for (const bad of ["CI-12", "ci-1", "CI-1 ", "constructor", "__proto__", "", null, undefined, 1]) expect(ciPhaseDef(bad), String(bad)).toBeUndefined();
    const c = ciPhaseClosure("CI-6");
    expect(c.phases).toEqual(["CI-0", "CI-1", "CI-3", "CI-5", "CI-6"]);
    expect(c.gates).toEqual([...new Set(c.gates)].sort());
    for (const g of ciPhaseDef("CI-0")?.required_gates ?? []) expect(c.gates).toContain(g);
    expect(ciPhaseClosure("CI-99" as CiPhaseId)).toEqual(EMPTY_CLOSURE);
    expect(ciPhaseClosure("CI-11").phases).toEqual(["CI-0", "CI-1", "CI-3", "CI-5", "CI-6", "CI-7", "CI-9", "CI-11"]);
  });

  it("L6: lukkingen bærer også fasenes egne ci.*-komponenter, læringslagets egne porter og fasene uten bygger (unike, sortert, frosset)", () => {
    expect(ciPhaseClosure("CI-0")).toMatchObject({ own_components: ["ci.contracts"], own_gates: [], unbuilt_phases: [] });
    expect(ciPhaseClosure("CI-1")).toMatchObject({ own_components: ["ci.contracts", "ci.experience-ledger"], own_gates: ["G09"], unbuilt_phases: [] });
    expect(ciPhaseClosure("CI-6")).toMatchObject({ own_components: ["ci.contracts", "ci.experience-ledger", "ci.practice", "ci.skill-learning"], own_gates: ["G09"], unbuilt_phases: [] });
    expect(ciPhaseClosure("CI-7")).toMatchObject({ own_gates: ["G09"], unbuilt_phases: ["CI-7"] });
    expect(ciPhaseClosure("CI-11")).toMatchObject({
      own_components: ["ci.contracts", "ci.experience-ledger", "ci.practice", "ci.recall-unlearning", "ci.skill-learning"],
      own_gates: ["G09"],
      unbuilt_phases: ["CI-7", "CI-11"]
    });
    expect(ciPhaseClosure("CI-10")).toMatchObject({ own_components: ["ci.contracts", "ci.experience-ledger", "ci.relational-learning"], unbuilt_phases: [] });
    for (const id of CI_PHASE_IDS) {
      const c = ciPhaseClosure(id);
      for (const list of [c.own_components, c.own_gates]) {
        expect(Object.isFrozen(list), id).toBe(true);
        expect([...list], id).toEqual([...new Set(list)].sort());
      }
      // Fasene uten bygger står i fasenes rekkefølge (CI-7 før CI-11), ikke i alfabetisk rekkefølge.
      expect(Object.isFrozen(c.unbuilt_phases), id).toBe(true);
      expect(c.unbuilt_phases, id).toEqual(c.phases.filter((p) => ciPhaseDef(p)?.components.length === 0));
      // Fasens egne komponenter står alltid i lukkingen, og en egen port (G09) står aldri blant de påkrevde oppstrøms-portene.
      for (const own of ciPhaseDef(id)?.components ?? []) expect(c.own_components, id).toContain(own);
      expect(c.gates, id).not.toContain("G09");
    }
  });

  it("L6: lukkingen over en egen fasetabell regner ut egne komponenter, egne porter og fasene uten bygger fra tabellen (ikke fra den virkelige)", () => {
    const def = (id: CiPhaseId, requires: CiPhaseId[], components: string[], own_gate: "G09" | null): CiPhaseDef => ({
      id,
      title_no: "syntetisk",
      components,
      requires_phases: requires,
      required_gates: ["G01"],
      own_gate,
      required_components: [],
      max_behavior: "none",
      live_requires_owner_decision: false
    });
    const table = [def("CI-0", [], ["x.b", "x.a"], null), def("CI-1", ["CI-0"], [], "G09"), def("CI-2", ["CI-1"], ["x.a", "x.c"], "G09"), def("CI-3", [], [], null)];
    expect(ciPhaseClosureOver(table, "CI-2")).toMatchObject({ phases: ["CI-0", "CI-1", "CI-2"], own_components: ["x.a", "x.b", "x.c"], own_gates: ["G09"], unbuilt_phases: ["CI-1"] });
    expect(ciPhaseClosureOver(table, "CI-0")).toMatchObject({ own_components: ["x.a", "x.b"], own_gates: [], unbuilt_phases: [] });
    expect(ciPhaseClosureOver(table, "CI-3")).toMatchObject({ own_components: [], own_gates: [], unbuilt_phases: ["CI-3"] });
  });

  it("fasekravene er PINNET: forutgående faser, oppstrøms-porter og oppstrøms-komponenter (med minsteversjon når den ikke er 0.1.0) står som bestemt; en endring er bevisst og må endres her", () => {
    const PINNED: Readonly<Record<string, { requires: string[]; gates: string[]; components: string[] }>> = {
      "CI-0": { requires: [], gates: ["G01", "G02"], components: ["core.event-contracts", "program.canonical-index"] },
      "CI-1": { requires: ["CI-0"], gates: ["G04", "G05", "G08"], components: ["core.conversation", "core.event-transport@0.2.0", "core.ledgers", "core.tasks", "core.tool-gateway", "dx.correlation@0.2.0", "jx.commitments", "jx.crm-calls", "mc.org-authority", "ua.incidents", "ua.situations"] },
      "CI-2": { requires: ["CI-1"], gates: ["G04", "G08"], components: ["jx.control-center", "jx.knowledge-gap-workspace", "mc.org-authority"] },
      "CI-3": { requires: ["CI-1"], gates: ["G06", "G07"], components: ["ev.capability-registry", "ev.eval-lab", "ev.evolution-gates", "ex.expert-registry"] },
      "CI-4": { requires: ["CI-1"], gates: ["G06", "G08", "G16"], components: ["ev.evolution-gates", "jx.impact-ledger"] },
      "CI-5": { requires: ["CI-3"], gates: ["G06", "G12"], components: ["core.model-gateway", "core.tasks", "ev.eval-lab"] },
      "CI-6": { requires: ["CI-3", "CI-5"], gates: ["G04", "G06"], components: ["ev.capability-registry", "ev.evolution-gates", "mc.org-authority"] },
      "CI-7": { requires: ["CI-6"], gates: ["G05", "G08"], components: [] },
      "CI-8": { requires: ["CI-1"], gates: ["G06", "G08", "G10", "G11"], components: ["core.watchdog", "dx.diagnostic-index", "ev.evolution-gates", "ua.incidents"] },
      "CI-9": { requires: ["CI-1"], gates: ["G04", "G06", "G07"], components: ["core.erasure", "ev.evolution-gates", "ex.expert-registry", "mc.privacy-erasure"] },
      "CI-10": { requires: ["CI-1"], gates: ["G05", "G06", "G08"], components: ["ev.evolution-gates", "jx.crm-calls", "ua.comms", "ua.conversation-graph"] },
      "CI-11": { requires: ["CI-7", "CI-9"], gates: ["G04", "G06", "G12"], components: [] }
    };
    const actual = Object.fromEntries(
      CI_PHASES.map((p) => [p.id, { requires: [...p.requires_phases], gates: [...p.required_gates], components: p.required_components.map((c) => (c.min_contract_version === "0.1.0" ? c.component_id : `${c.component_id}@${c.min_contract_version}`)) }])
    );
    expect(actual).toEqual(PINNED);
  });

  it("lukkingen over en egen fasetabell tar den HØYESTE minsteversjonen per komponent, uansett hvilken fase som nevner den først (versjonsregelen har ellers ingen dekning: den virkelige tabellen har ingen komponent med to ulike minsteversjoner)", () => {
    const def = (id: CiPhaseId, requires: CiPhaseId[], components: Array<[string, string]>): CiPhaseDef => ({
      id,
      title_no: "syntetisk",
      components: [],
      requires_phases: requires,
      required_gates: ["G01"],
      own_gate: null,
      required_components: components.map(([component_id, min_contract_version]) => ({ component_id, min_contract_version })),
      max_behavior: "none",
      live_requires_owner_decision: false
    });
    const table = [
      def("CI-0", [], [["x.a", "0.1.0"], ["x.b", "0.3.0"], ["x.c", "0.9.0"]]),
      def("CI-1", ["CI-0"], [["x.a", "0.2.0"], ["x.b", "0.1.0"], ["x.c", "0.10.0"]])
    ];
    expect(ciPhaseClosureOver(table, "CI-1").components).toEqual([
      { component_id: "x.a", min_contract_version: "0.2.0" },
      { component_id: "x.b", min_contract_version: "0.3.0" },
      { component_id: "x.c", min_contract_version: "0.10.0" }
    ]);
    expect(ciPhaseClosureOver(table, "CI-0").components.map((c) => c.min_contract_version)).toEqual(["0.1.0", "0.3.0", "0.9.0"]);
    expect(ciPhaseClosureOver(table, "CI-1").phases).toEqual(["CI-0", "CI-1"]);
    expect(ciPhaseClosureOver(table, "CI-1").gates).toEqual(["G01"]);
    // En fase utenfor tabellen, og ikke-streng-id, gir en tom lukking.
    expect(ciPhaseClosureOver(table, "CI-9")).toEqual(EMPTY_CLOSURE);
    for (const bad of [null, undefined, 1, {}, "__proto__", "constructor"]) expect(ciPhaseClosureOver(table, bad), String(bad)).toEqual(EMPTY_CLOSURE);
    // Den virkelige tabellen gir nøyaktig det `ciPhaseClosure` gir.
    for (const id of CI_PHASE_IDS) expect(ciPhaseClosureOver(CI_PHASES, id), id).toEqual(ciPhaseClosure(id));
  });
});

describe("ciPhaseReadiness: svarer ALLTID activation_decision false", () => {
  it("alle porter PASS og alle fingeravtrykk stemmer: fasene med bygde forgjengere er klare for eierens beslutning, CI-7 og CI-11 (ingen bygger) er det ALDRI; ingen aktivering uansett", () => {
    const withoutBuilder = CI_PHASE_IDS.filter((id) => ciPhaseClosure(id).unbuilt_phases.length > 0);
    expect(withoutBuilder).toEqual(["CI-7", "CI-11"]);
    expect(BUILT()).toEqual(["CI-0", "CI-1", "CI-2", "CI-3", "CI-4", "CI-5", "CI-6", "CI-8", "CI-9", "CI-10"]);
    for (const id of CI_PHASE_IDS) {
      const r = ready(id);
      expect(r.activation_decision, id).toBe(false);
      expect(r.missing_gates, id).toEqual([]);
      expect(r.failed_gates, id).toEqual([]);
      expect(r.degraded_components, id).toEqual([]);
      expect(r.unverified_components, id).toEqual([]);
      expect(r.problems, id).toEqual([]);
      if (withoutBuilder.includes(id)) {
        expect(r.state, id).toBe("NOT_READY");
        expect(r.unbuilt_phases, id).toEqual(ciPhaseClosure(id).unbuilt_phases);
        expect(r.note_no, id).toMatch(/bygger/);
      } else {
        expect(r.state, id).toBe("READY_FOR_OWNER_DECISION");
        expect(r.unbuilt_phases, id).toEqual([]);
        expect(r.note_no, id).toMatch(/Rådgivende/);
        expect(r.note_no, id).toMatch(/eier/i);
        expect(r.note_no, id).toMatch(/aktiverer aldri/);
      }
    }
  });

  it("L6: notene er pinnet ordrett, og READY-noten villeder ikke (den sier «forutsetningene er til stede», er rådgivende og begynner ikke med «Klar»)", () => {
    const notes = {
      ready: ready("CI-1").note_no,
      notReady: ready("CI-1", {}).note_no,
      blocked: ready("CI-1", { ...PASS_ALL(), G05: "FAIL" }).note_no,
      degraded: ready("CI-1", PASS_ALL(), { ...MATCH_ALL(), "core.ledgers": false }).note_no
    };
    expect(notes.ready).toBe(
      "Forutsetningene er til stede for hele lukkingen (oppstrøms-porter PASS, fingeravtrykk à jour også for læringslagets egne komponenter, alle faser bygd, ingen FAIL på læringslagets egen port). Rådgivende og ingen anbefaling: akseptansekartets rader og testkvalitet vurderes ikke. Funksjonen aktiverer aldri noe: aktivering er en navngitt eierbeslutning, og live atferd er begrenset til data-/kontekstnivå."
    );
    expect(notes.ready.startsWith("Klar")).toBe(false);
    expect(notes.notReady).toBe("Ikke klar: oppstrøms-porter mangler, fingeravtrykk er ikke bekreftet, eller en fase i lukkingen har ingen bygger. Ingenting aktiveres.");
    expect(notes.blocked).toBe("Blokkert: minst én påkrevd port, eller læringslagets egen port for en fase i lukkingen, står som FAIL. Ingenting aktiveres.");
    expect(notes.degraded).toBe("Degradert: en kontrakt er endret etter evidensen. Fasen må re-testes og porten registreres på nytt før den kan vurderes igjen. Ingenting aktiveres.");
  });

  it("L6: en fase uten bygger er aldri klar, og FAIL vinner over det; CI-11 hviler dessuten på CI-7 (begge listes i fasenes rekkefølge)", () => {
    expect(ready("CI-7")).toMatchObject({ state: "NOT_READY", unbuilt_phases: ["CI-7"], missing_gates: [], failed_gates: [], activation_decision: false });
    expect(ready("CI-11")).toMatchObject({ state: "NOT_READY", unbuilt_phases: ["CI-7", "CI-11"], missing_gates: [], failed_gates: [], activation_decision: false });
    expect(ready("CI-7", { ...PASS_ALL(), G05: "FAIL" })).toMatchObject({ state: "BLOCKED", failed_gates: ["G05"], unbuilt_phases: ["CI-7"] });
    expect(ready("CI-7", { ...PASS_ALL(), G05: "OPEN" })).toMatchObject({ state: "NOT_READY", missing_gates: ["G05"], unbuilt_phases: ["CI-7"] });
    // Uten en bygger-fase i lukkingen hjelper det ikke at alt annet er perfekt, heller ikke med degradering: NOT_READY (ikke DEGRADED) rapporterer det strukturelle først.
    expect(ready("CI-7", PASS_ALL(), { ...MATCH_ALL(), "ci.contracts": false })).toMatchObject({ state: "NOT_READY", degraded_components: ["ci.contracts"], unbuilt_phases: ["CI-7"] });
    // En fase som kun hviler på bygde faser påvirkes ikke.
    expect(ready("CI-6").unbuilt_phases).toEqual([]);
  });

  it("L6: fasenes EGNE ci.*-komponenter må ha fingeravtrykk som stemmer: avvik gir DEGRADED, manglende opplysning gir NOT_READY, også for en FORUTGÅENDE fase og for ci.contracts (CI-0 er forgjenger til alle)", () => {
    expect(ready("CI-1", PASS_ALL(), { ...MATCH_ALL(), "ci.experience-ledger": false })).toMatchObject({ state: "DEGRADED", degraded_components: ["ci.experience-ledger"], unverified_components: [], activation_decision: false });
    // Forgjengerens egen komponent (CI-1 sin ledger) degraderer CI-3 og CI-6, men ikke CI-0 og ikke CI-2's forgjenger-uavhengige komponenter (CI-2 hviler også på CI-1).
    for (const id of ["CI-2", "CI-3", "CI-4", "CI-5", "CI-6", "CI-8", "CI-9", "CI-10"] as const) {
      expect(ready(id, PASS_ALL(), { ...MATCH_ALL(), "ci.experience-ledger": false }).degraded_components, id).toEqual(["ci.experience-ledger"]);
    }
    expect(ready("CI-0", PASS_ALL(), { ...MATCH_ALL(), "ci.experience-ledger": false }).state).toBe("READY_FOR_OWNER_DECISION");
    // En egen komponent utenfor lukkingen teller ikke: ci.practice (CI-5) angår ikke CI-1 eller CI-3.
    for (const id of ["CI-1", "CI-3", "CI-8"] as const) expect(ready(id, PASS_ALL(), { ...MATCH_ALL(), "ci.practice": false }).state, id).toBe("READY_FOR_OWNER_DECISION");
    expect(ready("CI-5", PASS_ALL(), { ...MATCH_ALL(), "ci.practice": false }).degraded_components).toEqual(["ci.practice"]);
    // ci.contracts hører til CI-0 og er med i ALLE faser.
    for (const id of BUILT()) expect(ready(id, PASS_ALL(), { ...MATCH_ALL(), "ci.contracts": false }), id).toMatchObject({ state: "DEGRADED", degraded_components: ["ci.contracts"] });
    // Manglende opplysning (utelatt, ikke boolsk, feil type) om en egen komponent: NOT_READY, og komponenten listes som uverifisert.
    const without = { ...MATCH_ALL() } as Record<string, unknown>;
    delete without["ci.skill-learning"];
    expect(ready("CI-3", PASS_ALL(), without)).toMatchObject({ state: "NOT_READY", unverified_components: ["ci.skill-learning"], degraded_components: [] });
    expect(ready("CI-1", PASS_ALL(), without).state).toBe("READY_FOR_OWNER_DECISION");
    for (const bad of ["true", 1, null, {}, "yes", 0]) expect(ready("CI-1", PASS_ALL(), { ...MATCH_ALL(), "ci.experience-ledger": bad }), String(bad)).toMatchObject({ state: "NOT_READY", unverified_components: ["ci.experience-ledger"] });
    // Oppstrøms og egne komponenter listes sammen, sortert og uten duplikater.
    const both = ready("CI-1", PASS_ALL(), { ...MATCH_ALL(), "ci.experience-ledger": false, "core.ledgers": false });
    expect(both.degraded_components).toEqual(["ci.experience-ledger", "core.ledgers"]);
  });

  it("L6: læringslagets egen port (G09) blokkerer med FAIL for fasene den er knyttet til (og alle som hviler på dem), men kreves aldri som PASS og står aldri som manglende", () => {
    const fail = { ...PASS_ALL(), G09: "FAIL" };
    for (const id of CI_PHASE_IDS) {
      const r = ready(id, fail);
      if (id === "CI-0") expect(r, id).toMatchObject({ state: "READY_FOR_OWNER_DECISION", failed_gates: [] });
      else expect(r, id).toMatchObject({ state: "BLOCKED", failed_gates: ["G09"], missing_gates: [], activation_decision: false });
    }
    // CI-7 og CI-11 har selv ingen port, men hviler på faser som har den.
    expect(ready("CI-7", fail).failed_gates).toEqual(["G09"]);
    expect(ready("CI-11", fail).failed_gates).toEqual(["G09"]);
    // PASS, OPEN, manglende og skrøpelige verdier på G09 har ingen virkning (kun den eksakte FAIL blokkerer).
    for (const value of ["PASS", "OPEN", "pass", "fail", "FAIL ", "", null, undefined, 1, true, {}]) {
      const gates: Record<string, unknown> = { ...PASS_ALL(), G09: value };
      expect(ready("CI-3", gates), JSON.stringify(value)).toMatchObject({ state: "READY_FOR_OWNER_DECISION", failed_gates: [], missing_gates: [] });
    }
    const absent = { ...PASS_ALL() } as Record<string, unknown>;
    delete absent["G09"];
    expect(ready("CI-6", absent)).toMatchObject({ state: "READY_FOR_OWNER_DECISION", missing_gates: [], failed_gates: [] });
    // G09 FAIL og en manglende oppstrøms-port: begge listes, FAIL vinner.
    expect(ready("CI-3", { ...fail, G06: "OPEN" })).toMatchObject({ state: "BLOCKED", failed_gates: ["G09"], missing_gates: ["G06"] });
    // En oppstrøms-port som feiler og G09 som feiler: begge i failed, sortert.
    expect(ready("CI-3", { ...fail, G06: "FAIL" })).toMatchObject({ state: "BLOCKED", failed_gates: ["G06", "G09"] });
    // G09 i inndata er en egen nøkkel som alle andre: en arvet nøkkel teller ikke.
    expect(ready("CI-3", Object.create({ ...fail }) as Record<string, string>).failed_gates).toEqual([]);
  });

  it("uten porter (tom, manglende, OPEN) er fasen ikke klar og alle manglende porter listes (transitivt, fra forutgående faser også)", () => {
    for (const gates of [{}, Object.fromEntries(Object.keys(PASS_ALL()).map((g) => [g, "OPEN"]))]) {
      const r = ready("CI-6", gates);
      expect(r).toMatchObject({ activation_decision: false, state: "NOT_READY", failed_gates: [] });
      expect(r.missing_gates).toEqual(ciPhaseClosure("CI-6").gates);
    }
    const partial = { ...PASS_ALL(), G06: "OPEN", G01: "OPEN" };
    expect(ready("CI-6", partial).missing_gates).toEqual(["G01", "G06"]);
    expect(ready("CI-1", partial).missing_gates).toEqual(["G01"]);
    expect(ready("CI-0", { G01: "PASS", G02: "PASS" })).toMatchObject({ state: "READY_FOR_OWNER_DECISION" });
  });

  it("en port som feiler blokkerer fasen (BLOCKED) og vinner over det som mangler", () => {
    const r = ready("CI-3", { ...PASS_ALL(), G07: "FAIL", G06: "OPEN" });
    expect(r).toMatchObject({ activation_decision: false, state: "BLOCKED", failed_gates: ["G07"], missing_gates: ["G06"] });
  });

  it("kun den eksakte verdien PASS teller: små bokstaver, blanke, tall, boolske verdier og objekter er ikke PASS", () => {
    for (const bad of ["pass", "Pass", "PASS ", " PASS", "true", "OK", "", 1, true, null, undefined, {}, []]) {
      const r = ready("CI-0", { ...PASS_ALL(), G01: bad });
      expect(r.state, JSON.stringify(bad)).toBe("NOT_READY");
      expect(r.missing_gates, JSON.stringify(bad)).toEqual(["G01"]);
      expect(r.activation_decision).toBe(false);
    }
  });

  it("en kontraktbump (fingeravtrykket stemmer ikke lenger) degraderer en ellers klar fase, og komponenten listes; uten opplysning om fingeravtrykket er fasen ikke klar", () => {
    const c = ciPhaseDef("CI-3")?.required_components[0]?.component_id as string;
    const bumped = ready("CI-3", PASS_ALL(), { ...MATCH_ALL(), [c]: false });
    expect(bumped).toMatchObject({ activation_decision: false, state: "DEGRADED", degraded_components: [c], unverified_components: [] });
    const unknown = { ...MATCH_ALL() } as Record<string, boolean | undefined>;
    delete unknown[c];
    expect(ready("CI-3", PASS_ALL(), unknown)).toMatchObject({ activation_decision: false, state: "NOT_READY", unverified_components: [c], degraded_components: [] });
    for (const bad of ["true", 1, null, {}, "yes"]) expect(ready("CI-3", PASS_ALL(), { ...MATCH_ALL(), [c]: bad }), String(bad)).toMatchObject({ state: "NOT_READY", unverified_components: [c] });
  });

  it("et avvik hos en komponent i en FORUTGÅENDE fase degraderer også denne fasen (lukkingen gjelder fingeravtrykk, ikke bare porter)", () => {
    const upstream = ciPhaseDef("CI-1")?.required_components[0]?.component_id as string;
    expect(ready("CI-3", PASS_ALL(), { ...MATCH_ALL(), [upstream]: false }).degraded_components).toContain(upstream);
    expect(ready("CI-0", PASS_ALL(), { ...MATCH_ALL(), [upstream]: false })).toMatchObject({ state: "READY_FOR_OWNER_DECISION" });
  });

  it("en manglende port vinner over degradering (fasen var ikke klar, så det er ikke noe å degradere); en feilet port vinner over begge", () => {
    const c = ciPhaseDef("CI-3")?.required_components[0]?.component_id as string;
    expect(ready("CI-3", { ...PASS_ALL(), G06: "OPEN" }, { ...MATCH_ALL(), [c]: false })).toMatchObject({ state: "NOT_READY", degraded_components: [c], missing_gates: ["G06"] });
    expect(ready("CI-3", { ...PASS_ALL(), G06: "FAIL" }, { ...MATCH_ALL(), [c]: false })).toMatchObject({ state: "BLOCKED", degraded_components: [c], failed_gates: ["G06"] });
  });

  it("ukjent fase, ugyldige inndata og fiendtlige objekter gir NOT_READY uten å kaste, og aldri en aktivering", () => {
    for (const phase of ["CI-12", "ci-3", "CI-3 ", "constructor", "__proto__", "", null, undefined, 3, {}]) {
      const r = ciPhaseReadiness(phase, PASS_ALL(), MATCH_ALL());
      expect(r, String(phase)).toMatchObject({ activation_decision: false, state: "NOT_READY", problems: ["unknown_phase"], phases_checked: [] });
    }
    const throwing = new Proxy({}, { get() { throw new Error("hemmelig"); }, has() { throw new Error("hemmelig"); }, ownKeys() { throw new Error("hemmelig"); }, getOwnPropertyDescriptor() { throw new Error("hemmelig"); } });
    for (const bad of [null, undefined, 1, "x", [], () => 1, throwing, Symbol("s")]) {
      let r: CiPhaseReadiness | undefined;
      expect(() => { r = ciPhaseReadiness("CI-1", bad, bad); }, String(typeof bad)).not.toThrow();
      expect(r?.activation_decision).toBe(false);
      expect(r?.state).not.toBe("READY_FOR_OWNER_DECISION");
      expect(JSON.stringify(r)).not.toContain("hemmelig");
    }
  });

  it("prototypenøkler i inndata teller ikke som porter eller fingeravtrykk (kun egne nøkler)", () => {
    const inheritedGates = Object.create(PASS_ALL()) as Record<string, string>;
    expect(ready("CI-0", inheritedGates).state).toBe("NOT_READY");
    const inheritedFp = Object.create(MATCH_ALL()) as Record<string, boolean>;
    expect(ready("CI-1", PASS_ALL(), inheritedFp).state).toBe("NOT_READY");
    expect(ready("CI-0", { constructor: "PASS", __proto__: { G01: "PASS" } }).state).toBe("NOT_READY");
  });

  it("er ren og deterministisk: inndata endres ikke, samme inndata gir samme svar, svaret er frosset, og feltene er sortert", () => {
    const gates = { ...PASS_ALL(), G05: "OPEN", G08: "FAIL" };
    const fp = { ...MATCH_ALL(), "core.tool-gateway": false };
    const before = JSON.stringify([gates, fp]);
    const a = ciPhaseReadiness("CI-1", gates, fp);
    const b = ciPhaseReadiness("CI-1", gates, fp);
    expect(b).toEqual(a);
    expect(JSON.stringify([gates, fp])).toBe(before);
    expect(Object.isFrozen(a)).toBe(true);
    for (const list of [a.missing_gates, a.failed_gates, a.degraded_components, a.unverified_components, a.phases_checked]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect([...list]).toEqual([...list].sort());
    }
  });

  it("egenskapstest (5000 tilfeldige tilstander): activation_decision er alltid false, READY betyr nøyaktig at ALLE oppstrøms-porter er PASS, ALLE fingeravtrykk (oppstrøms OG egne) stemmer, ALLE faser i lukkingen har en bygger og læringslagets egen port ikke er FAIL (uavhengig orakel)", () => {
    let s = 99;
    const rnd = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
    const statuses = ["PASS", "PASS", "PASS", "PASS", "PASS", "PASS", "PASS", "OPEN", "FAIL", "pass", undefined, null] as const;
    const flags = [true, true, true, false, undefined, "true"] as const;
    let readyCount = 0;
    let blockedByOwnGate = 0;
    const states = new Set<string>();
    for (let i = 0; i < 5000; i += 1) {
      const phase = CI_PHASE_IDS[Math.floor(rnd() * CI_PHASE_IDS.length)] as CiPhaseId;
      const gates: Record<string, unknown> = {};
      for (let g = 1; g <= 17; g += 1) {
        const v = statuses[Math.floor(rnd() * statuses.length)];
        if (rnd() < 0.97 || v !== "PASS") gates[`G${String(g).padStart(2, "0")}`] = v;
      }
      const fp: Record<string, unknown> = {};
      for (const p of CI_PHASES) for (const c of p.required_components) fp[c.component_id] = rnd() < 0.985 ? true : flags[Math.floor(rnd() * flags.length)];
      for (const p of CI_PHASES) for (const c of p.components) fp[c] = rnd() < 0.985 ? true : flags[Math.floor(rnd() * flags.length)];
      const r = ciPhaseReadiness(phase, gates, fp);
      states.add(r.state);
      expect(r.activation_decision).toBe(false);
      const closure = ciPhaseClosure(phase);
      const allPass = closure.gates.every((g) => gates[g] === "PASS");
      const allMatch = [...closure.components.map((c) => c.component_id), ...closure.own_components].every((id) => fp[id] === true);
      const built = closure.phases.every((id) => (CI_PHASES.find((p) => p.id === id)?.components.length ?? 0) > 0);
      const ownFail = closure.own_gates.some((g) => gates[g] === "FAIL");
      const upstreamFail = closure.gates.some((g) => gates[g] === "FAIL");
      expect(r.state === "READY_FOR_OWNER_DECISION", `${phase} ${JSON.stringify(gates)}`).toBe(allPass && allMatch && built && !ownFail);
      if (r.state === "READY_FOR_OWNER_DECISION") readyCount += 1;
      expect(r.state === "BLOCKED", `${phase} ${JSON.stringify(gates)}`).toBe(upstreamFail || ownFail);
      if (ownFail && !upstreamFail) blockedByOwnGate += 1;
      if (!built) expect(r.state).not.toBe("READY_FOR_OWNER_DECISION");
    }
    expect(readyCount).toBeGreaterThan(20);
    expect(blockedByOwnGate).toBeGreaterThan(20);
    expect([...states].sort()).toEqual(["BLOCKED", "DEGRADED", "NOT_READY", "READY_FOR_OWNER_DECISION"]);
  });
});
