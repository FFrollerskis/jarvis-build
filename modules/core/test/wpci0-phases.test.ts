import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CI_PHASES, CI_PHASE_IDS, ciPhaseClosure, ciPhaseReadiness, type CiPhaseId } from "@jarvis/contracts";
import { ciSkipFindings } from "../../../ops/acceptance/test/ci-skip-guard.mjs";
import { contractFingerprint } from "../../../packages/contracts/src/program/hash.ts";
import { collectRepoFacts, loadProgramData, makeFileReader } from "../../../packages/contracts/src/program/fs-loader.ts";
import { evaluateGate, makeGateContext } from "../../../packages/contracts/src/program/gates.ts";
import { satisfiesRange } from "../../../packages/contracts/src/program/semver.ts";
// @ts-expect-error - .mjs uten typer
import * as serviceEnvModule from "../../../infra/local/service-env.mjs";
import { DECLARED_LEARNING_FLAGS, declaredFlagLineViolations, evaluatedServiceEnvViolations, learningFlagViolations, loadFlagSources } from "./fixtures/wpci0-flag-scan.ts";

/**
 * WP-CI0 K6 (repo-vakt): fase- og portvakten mot det VIRKELIGE programmet. (1) Hver G-id og komponent i fasetabellen finnes i indeksen. (2) Hver `ci.*`-skjerv har avhengigheter som dekker fasene den bygger, med minst fasens
 * minsteversjoner, og fasene skjervene bygger står i skjervens eget `subsystem`. (3) `ciPhaseReadiness` mot de faktiske porte- og fingeravtrykkdataene svarer aldri aktivering. (4) INGEN læringsflagg
 * (`JARVIS_LEARNING_*`, `JARVIS_RELATIONAL_LEARNING_*`, `JARVIS_CI_*`) står `true`/`1`/`on` i compose, `service-env.mjs`-standardverdier eller `.env.example`. Skannerne har selvtester: ellers er vakten vakuøs.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const data = loadProgramData(ROOT);
const byId = new Map(data.components.map((c) => [c.component_id, c]));
const gateIds = new Set(data.gates.map((g) => g.id));
const ciShards = data.components.filter((c) => c.component_id.startsWith("ci.") && c.component_id !== "ci.contracts");
const phasesOf = (subsystem: string): CiPhaseId[] => [...subsystem.matchAll(/\bCI-(\d{1,2})\b/g)].map((m) => `CI-${m[1]}` as CiPhaseId).filter((id) => (CI_PHASE_IDS as readonly string[]).includes(id));

describe("fasetabellen mot programindeksen", () => {
  it("hver G-id finnes som port, og hver komponent (bygger og oppstrøms) finnes som komponent i indeksen", () => {
    expect(gateIds.size).toBe(17);
    for (const p of CI_PHASES) {
      for (const g of p.required_gates) expect(gateIds.has(g), `${p.id}: ${g}`).toBe(true);
      for (const c of p.components) expect(byId.has(c), `${p.id}: bygger ${c}`).toBe(true);
      for (const r of p.required_components) expect(byId.has(r.component_id), `${p.id}: oppstrøms ${r.component_id}`).toBe(true);
    }
  });

  it("en oppstrøms-komponent som allerede er bygd har minst fasens minsteversjon; en port fasen krever har ikke fasens egne komponenter bundet (ingen sirkel)", () => {
    for (const p of CI_PHASES) {
      for (const r of p.required_components) {
        const c = byId.get(r.component_id);
        if (c?.contract.version !== null && c?.contract.version !== undefined) expect(satisfiesRange(c.contract.version, { min: r.min_contract_version, max: "999.x" }), `${p.id}: ${r.component_id}@${c.contract.version} < ${r.min_contract_version}`).toBe(true);
      }
      for (const g of p.required_gates) {
        const bound = data.gates.find((x) => x.id === g)?.bound_components ?? [];
        for (const own of p.components) expect(bound, `${p.id} krever ${g}, som er bundet til fasens egen komponent ${own}`).not.toContain(own);
      }
    }
  });

  it("ci.*-skjervene og fasene stemmer: hver skjerv bygger akkurat fasene som står i subsystem, og hver fase med komponenter peker på en skjerv", () => {
    expect(ciShards.length).toBeGreaterThanOrEqual(7);
    for (const s of ciShards) {
      const claimed = phasesOf(s.canonical_owner.subsystem);
      const fromTable = CI_PHASES.filter((p) => p.components.includes(s.component_id)).map((p) => p.id);
      expect(claimed.length, `${s.component_id}: subsystem «${s.canonical_owner.subsystem}» nevner ingen fase`).toBeGreaterThan(0);
      expect(fromTable, s.component_id).toEqual(claimed);
    }
    for (const p of CI_PHASES) for (const c of p.components) expect(byId.has(c), `${p.id} -> ${c}`).toBe(true);
    // Fasene uten skjerv er nøyaktig de som ikke har noen komponent ennå (CI-7 og CI-11); en skjerv for dem er en bevisst endring her.
    const covered = new Set(CI_PHASES.filter((p) => p.components.length > 0).map((p) => p.id));
    expect(CI_PHASE_IDS.filter((id) => !covered.has(id))).toEqual(["CI-7", "CI-11"]);
  });

  it("alle ci.*-skjerver har avhengigheter som DEKKER fasetabellen: hver oppstrøms-komponent i fasene skjerven bygger er en avhengighet, med minst fasens minsteversjon", () => {
    for (const s of ciShards) {
      const deps = new Map(s.dependencies.map((d) => [d.component_id, d]));
      for (const id of phasesOf(s.canonical_owner.subsystem)) {
        const phase = CI_PHASES.find((p) => p.id === id);
        for (const r of phase?.required_components ?? []) {
          const dep = deps.get(r.component_id);
          expect(dep, `${s.component_id} (${id}) mangler avhengighet til ${r.component_id}`).toBeDefined();
          if (dep !== undefined) expect(satisfiesRange(dep.min, { min: r.min_contract_version, max: "999.x" }), `${s.component_id} -> ${r.component_id}: min ${dep.min} < fasens ${r.min_contract_version}`).toBe(true);
        }
      }
    }
  });

  it("vakten er ikke vakuøs: fasetabellen krever faktisk avhengigheter, og en skjerv uten dem ville feilet (selvtest av dekningsregelen)", () => {
    const required = CI_PHASES.flatMap((p) => p.required_components.map((r) => `${p.id}:${r.component_id}`));
    expect(required.length).toBeGreaterThan(30);
    const ledger = byId.get("ci.experience-ledger");
    const without = (ledger?.dependencies ?? []).filter((d) => d.component_id !== "dx.correlation");
    const missing = (CI_PHASES.find((p) => p.id === "CI-1")?.required_components ?? []).filter((r) => !without.some((d) => d.component_id === r.component_id));
    expect(missing.map((m) => m.component_id)).toEqual(["dx.correlation"]);
  });
});

describe("readiness mot de faktiske programdataene (porter og kontraktfingeravtrykk)", () => {
  const ctx = makeGateContext(data.components, makeFileReader(ROOT));
  const effective: Record<string, string> = Object.fromEntries(data.gates.map((g) => [g.id, evaluateGate(g, ctx).effective]));
  const reader = makeFileReader(ROOT);
  /** Fingeravtrykket stemmer (true), stemmer ikke (false) eller finnes ikke (utelatt: planlagt eller uten kontraktfiler). */
  const fingerprints: Record<string, boolean> = {};
  for (const c of data.components) {
    if (c.contract.fingerprint === null || c.contract.files.length === 0) continue;
    const hashes = c.contract.files.map((path) => ({ path, sha256: reader.file_sha256(path) }));
    if (hashes.some((h) => h.sha256 === null)) fingerprints[c.component_id] = false;
    else fingerprints[c.component_id] = contractFingerprint(hashes.map((h) => ({ path: h.path, sha256: h.sha256 as string }))) === c.contract.fingerprint;
  }

  it("leser faktisk programmet: 17 porter, og kontraktfingeravtrykk for alle bygde komponenter med kontraktfiler", () => {
    expect(Object.keys(effective)).toHaveLength(17);
    expect(Object.keys(fingerprints).length).toBeGreaterThan(30);
  });

  it("hver fase svarer activation_decision false mot ekte data, og svaret samsvarer med et uavhengig orakel over de samme dataene", () => {
    for (const id of CI_PHASE_IDS) {
      const r = ciPhaseReadiness(id, effective, fingerprints);
      expect(r.activation_decision, id).toBe(false);
      const closure = ciPhaseClosure(id);
      const allPass = closure.gates.every((g) => effective[g] === "PASS");
      const allMatch = [...closure.components.map((c) => c.component_id), ...closure.own_components].every((c) => fingerprints[c] === true);
      const built = closure.unbuilt_phases.length === 0;
      const ownFail = closure.own_gates.some((g) => effective[g] === "FAIL");
      expect(r.state === "READY_FOR_OWNER_DECISION", `${id}: ${r.state}`).toBe(allPass && allMatch && built && !ownFail);
      expect(r.missing_gates, id).toEqual(closure.gates.filter((g) => effective[g] !== "PASS" && effective[g] !== "FAIL"));
      expect(r.unbuilt_phases, id).toEqual(closure.unbuilt_phases);
    }
  });

  it("L6: own_gate stemmer med porten i indeksen: G09 er bundet nøyaktig til skjervene fasene med own_gate bygges av (ci.contracts er ikke bundet), og hver bundet skjerv bygger en fase", () => {
    const g09 = data.gates.find((g) => g.id === "G09");
    const bound = new Set(g09?.bound_components ?? []);
    expect(bound.size).toBeGreaterThanOrEqual(7);
    expect(bound.has("ci.contracts")).toBe(false);
    for (const p of CI_PHASES) expect(p.own_gate === "G09", `${p.id}: own_gate ${String(p.own_gate)} mot bundet ${p.components.join(",")}`).toBe(p.components.some((c) => bound.has(c)));
    const built = new Set(CI_PHASES.flatMap((p) => p.components));
    for (const c of bound) expect(built.has(c), `${c} er bundet til G09 men bygger ingen fase`).toBe(true);
    // Fasene uten bygger har ingen egen port, og en egen port er aldri blant de påkrevde oppstrøms-portene.
    for (const p of CI_PHASES) {
      expect(p.required_gates, p.id).not.toContain("G09");
      if (p.components.length === 0) expect(p.own_gate, p.id).toBeNull();
    }
  });

  it("ingen port står som PASS uten evidens i dag, så ingen fase kan være klar: 0 av 17 er en ærlig status (NOT VERIFIED)", () => {
    const passes = data.gates.filter((g) => evaluateGate(g, ctx).effective === "PASS");
    for (const g of passes) expect(g.evidence_ref, g.id).not.toBeNull();
    if (passes.length === 0) for (const id of CI_PHASE_IDS) expect(ciPhaseReadiness(id, effective, fingerprints).state, id).not.toBe("READY_FOR_OWNER_DECISION");
  });

  it("en kontraktbump i en oppstrøms-komponent degraderer en ellers klar fase (selvtest mot de ekte komponentnavnene)", () => {
    const allPass = Object.fromEntries(data.gates.map((g) => [g.id, "PASS"]));
    const closure = ciPhaseClosure("CI-3");
    const allMatch = Object.fromEntries([...closure.components.map((c) => c.component_id), ...closure.own_components].map((id) => [id, true]));
    expect(ciPhaseReadiness("CI-3", allPass, allMatch).state).toBe("READY_FOR_OWNER_DECISION");
    expect(ciPhaseReadiness("CI-3", allPass, { ...allMatch, "ev.eval-lab": false })).toMatchObject({ state: "DEGRADED", degraded_components: ["ev.eval-lab"], activation_decision: false });
    // L6: også de EGNE ci.*-komponentene (ekte navn) degraderer, og G09 FAIL blokkerer fasen (egen port), mens G09 PASS aldri kreves.
    expect(ciPhaseReadiness("CI-3", allPass, { ...allMatch, "ci.skill-learning": false })).toMatchObject({ state: "DEGRADED", degraded_components: ["ci.skill-learning"] });
    expect(ciPhaseReadiness("CI-3", { ...allPass, G09: "FAIL" }, allMatch)).toMatchObject({ state: "BLOCKED", failed_gates: ["G09"], activation_decision: false });
    expect(ciPhaseReadiness("CI-3", { ...allPass, G09: "OPEN" }, allMatch).state).toBe("READY_FOR_OWNER_DECISION");
    // De uten bygger (CI-7 og CI-11) er aldri klare, selv med alt PASS og alle fingeravtrykk på plass.
    for (const id of ["CI-7", "CI-11"] as const) {
      const c = ciPhaseClosure(id);
      const match = Object.fromEntries([...c.components.map((x) => x.component_id), ...c.own_components].map((x) => [x, true]));
      expect(ciPhaseReadiness(id, allPass, match), id).toMatchObject({ state: "NOT_READY", activation_decision: false, unbuilt_phases: c.unbuilt_phases });
    }
  });
});

describe("læringsflagg står aldri på: ingen JARVIS_LEARNING_*, JARVIS_RELATIONAL_LEARNING_* eller JARVIS_CI_* med en verdi som ikke er AV (tom, off, false, 0, no, disabled)", () => {
  const sources = loadFlagSources(ROOT);

  it("compose-filene, service-env.mjs (tekst OG evaluerte data) og .env.example har ingen påslåtte, ulesbare eller dynamisk bygde læringsflagg (JX0-nivå: CRLF, enforce, flow, flerlinje, nøstet, tilordning, beregnede nøkler)", () => {
    expect(sources.map((s) => s.kind).sort()).toEqual(expect.arrayContaining(["compose", "env-example", "service-env"]));
    expect(learningFlagViolations(sources)).toEqual([]);
    expect(evaluatedServiceEnvViolations(serviceEnvModule as unknown as Record<string, unknown>)).toEqual([]);
  });

  it("skanneren er ikke vakuøs og er ikke avhengig av den grove navnetesten under: selvtestene per klasse, ikke-tomme gulv og injiserte brudd i de virkelige filene ligger i `wpci0-flag-scan.test.ts`", () => {
    const own = readFileSync(join(ROOT, "modules/core/test/wpci0-flag-scan.test.ts"), "utf8");
    for (const required of ["klasse 1", "klasse 3 (CRLF)", "klasse 4 (flow-stil)", "klasse 5 (flerlinjeverdi)", "klasse 6 (nøstet og sammensatt)", "klasse 7 (listeformen", "klasse 8 (dynamisk flaggnavn)", "evaluert lag", "ti ekte-fil-mutanter"]) expect(own, required).toContain(required);
    // Hvert brudd i en virkelig fil er en forskjell mot en ren fil: den rene fila gir null funn, og den mutérte gir minst ett (selve beviset ligger i den andre testfila).
    expect(learningFlagViolations(sources.map((s) => ({ ...s, text: `${s.text}\n${s.kind === "env-example" ? "JARVIS_LEARNING_X=enforce" : s.kind === "compose" ? "      JARVIS_LEARNING_X: enforce" : 'export const Z = { JARVIS_LEARNING_X: "enforce" };'}\n` }))).length).toBe(sources.length);
  });
});

describe("programindeksen er ikke svekket av CI0 (repo-fakta)", () => {
  it("ingen andre læringsflagg enn de erklærte er innført (kun de kanoniske linjene for de erklærte står i compose, service-env og .env.example), og indeksen leser repoet", () => {
    // WP-CI1a: `JARVIS_CI_EXPERIENCE` er erklært (AV, kun eierens beslutning slår det på); dets kanoniske linjer tas ut, og ingenting annet av læringsnavn får stå igjen.
    const canonicalLines = (path: string): string[] => DECLARED_LEARNING_FLAGS.flatMap((d) => [...(d.lines[path] ?? [])]);
    for (const path of ["infra/local/docker-compose.yml", "infra/local/service-env.mjs", ".env.example"]) {
      const rest = read(path).split("\n").filter((line) => !canonicalLines(path).includes(line.trimEnd())).join("\n");
      expect(rest, path).not.toMatch(/JARVIS_(?:LEARNING|RELATIONAL_LEARNING|CI)_/);
    }
    expect(declaredFlagLineViolations(loadFlagSources(ROOT))).toEqual([]);
    const facts = collectRepoFacts(ROOT, data.manifest);
    expect(facts.tables.size).toBeGreaterThan(150);
  });
});

describe("meta-vakt (L1): ingen CI0-testfil er skippet, utsatt eller betinget", () => {
  it("ingen wpci0-testfil har describe/it/test med skip, todo, only, fails, skipIf eller runIf (en skippet fasevakt gir en grønn, tom kjøring); filene vokter hverandre", () => {
    expect(ciSkipFindings(ROOT)).toEqual([]);
  });
});
