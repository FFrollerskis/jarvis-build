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
  return out;
};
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
    expect(ciPhaseClosure("CI-99" as CiPhaseId)).toEqual({ phases: [], gates: [], components: [] });
    expect(ciPhaseClosure("CI-11").phases).toEqual(["CI-0", "CI-1", "CI-3", "CI-5", "CI-6", "CI-7", "CI-9", "CI-11"]);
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
    expect(ciPhaseClosureOver(table, "CI-9")).toEqual({ phases: [], gates: [], components: [] });
    for (const bad of [null, undefined, 1, {}, "__proto__", "constructor"]) expect(ciPhaseClosureOver(table, bad), String(bad)).toEqual({ phases: [], gates: [], components: [] });
    // Den virkelige tabellen gir nøyaktig det `ciPhaseClosure` gir.
    for (const id of CI_PHASE_IDS) expect(ciPhaseClosureOver(CI_PHASES, id), id).toEqual(ciPhaseClosure(id));
  });
});

describe("ciPhaseReadiness: svarer ALLTID activation_decision false", () => {
  it("alle porter PASS og alle fingeravtrykk stemmer: klar for eierens beslutning, men aldri en aktivering", () => {
    for (const id of CI_PHASE_IDS) {
      const r = ready(id);
      expect(r.activation_decision, id).toBe(false);
      expect(r.state, id).toBe("READY_FOR_OWNER_DECISION");
      expect(r.missing_gates, id).toEqual([]);
      expect(r.failed_gates, id).toEqual([]);
      expect(r.degraded_components, id).toEqual([]);
      expect(r.unverified_components, id).toEqual([]);
      expect(r.problems, id).toEqual([]);
      expect(r.note_no, id).toMatch(/eier/i);
    }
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

  it("egenskapstest (5000 tilfeldige tilstander): activation_decision er alltid false, READY betyr alltid at ALLE porter er PASS og ALLE fingeravtrykk stemmer (uavhengig orakel)", () => {
    let s = 99;
    const rnd = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
    const statuses = ["PASS", "PASS", "PASS", "OPEN", "FAIL", "pass", undefined, null] as const;
    const flags = [true, true, true, false, undefined, "true"] as const;
    let readyCount = 0;
    for (let i = 0; i < 5000; i += 1) {
      const phase = CI_PHASE_IDS[Math.floor(rnd() * CI_PHASE_IDS.length)] as CiPhaseId;
      const gates: Record<string, unknown> = {};
      for (let g = 1; g <= 17; g += 1) {
        const v = statuses[Math.floor(rnd() * statuses.length)];
        if (rnd() < 0.97 || v !== "PASS") gates[`G${String(g).padStart(2, "0")}`] = v;
      }
      const fp: Record<string, unknown> = {};
      for (const p of CI_PHASES) for (const c of p.required_components) fp[c.component_id] = rnd() < 0.985 ? true : flags[Math.floor(rnd() * flags.length)];
      const r = ciPhaseReadiness(phase, gates, fp);
      expect(r.activation_decision).toBe(false);
      const closure = ciPhaseClosure(phase);
      const allPass = closure.gates.every((g) => gates[g] === "PASS");
      const allMatch = closure.components.every((c) => fp[c.component_id] === true);
      expect(r.state === "READY_FOR_OWNER_DECISION", `${phase} ${JSON.stringify(gates)}`).toBe(allPass && allMatch);
      if (r.state === "READY_FOR_OWNER_DECISION") readyCount += 1;
      if (closure.gates.some((g) => gates[g] === "FAIL")) expect(r.state).toBe("BLOCKED");
    }
    expect(readyCount).toBeGreaterThan(20);
  });
});
