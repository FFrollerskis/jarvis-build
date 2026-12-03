/**
 * WP-CI0 (HF6 CI-0, aktiveringsregelen H6-CI41, E1 #9/#12, D-397, D-CI-18): FASE- OG PORTVAKTEN for læringslaget. Tabellen sier, for hver fase CI-0..CI-11: hvilke komponenter som bygger den, hvilke forutgående faser den bygger på, hvilke oppstrøms-porter
 * (G-id i `config/program/gates/`) og hvilke oppstrøms-komponenter med hvilken MINSTE kontraktversjon den hviler på, og hva den høyst kan gjøre (`max_behavior`). DORMANT: rene data og en ren funksjon, ingen I/O, ingen flagg, ingenting kan aktivere noe.
 * Importerer aldri `src/program/*`; at hver G-id og komponent finnes, og at `ci.*`-skjervene dekker tabellen, er repo-vakter (`modules/core/test/wpci0-phases.test.ts`).
 *
 * `ciPhaseReadiness` svarer ALLTID `activation_decision: false` (typen er literalen `false`). Den kan bare si «klar for eierens beslutning» og liste det som mangler: aktivering er en navngitt eierbeslutning, og live læringsatferd er begrenset til
 * data-/kontekstnivå (aldri kode, prompt eller policy). Kun den eksakte porten `PASS` teller; en kontraktendring (fingeravtrykket stemmer ikke lenger med evidensens øyeblikksbilde) degraderer en ellers klar fase, og manglende opplysning om
 * fingeravtrykket er ikke «klar» (lukket feil). Avhengigheter følger forutgående faser transitivt.
 */

export const CI_PHASE_IDS = Object.freeze(["CI-0", "CI-1", "CI-2", "CI-3", "CI-4", "CI-5", "CI-6", "CI-7", "CI-8", "CI-9", "CI-10", "CI-11"] as const);
export type CiPhaseId = (typeof CI_PHASE_IDS)[number];

/**
 * Det en fase høyst kan gjøre: `none` = ingenting (revisjon); `passive` = lese og lagre refs, ingen atferdsendring; `sandbox_only` = øving i isolert sandkasse; `evidence_only` = skrive læringsevidens, blokkeringer og forslag
 * som andre eiere avgjør; `simulation_only` = simulering uten ekte kontoer; `data_context_live` = live gjenbruk på data-/kontekstnivå (kun CI-7, krever en navngitt eierbeslutning).
 */
export type CiPhaseBehavior = "none" | "passive" | "sandbox_only" | "evidence_only" | "simulation_only" | "data_context_live";

export interface CiRequiredComponent {
  readonly component_id: string;
  /** Laveste kontraktversjon fasen kan hvile på (komponenter som ikke er bygd ennå har ingen versjon: 0.1.0 er første). */
  readonly min_contract_version: string;
}

export interface CiPhaseDef {
  readonly id: CiPhaseId;
  readonly title_no: string;
  /** `ci.*`-komponentene som bygger fasen (tom = ingen skjerv ennå). */
  readonly components: readonly string[];
  readonly requires_phases: readonly CiPhaseId[];
  /** Oppstrøms-porter (G01-G17) som må stå som PASS. Aldri G09: det er læringslagets egen port. */
  readonly required_gates: readonly string[];
  readonly required_components: readonly CiRequiredComponent[];
  readonly max_behavior: CiPhaseBehavior;
  readonly live_requires_owner_decision: boolean;
}

const need = (component_id: string, min_contract_version = "0.1.0"): CiRequiredComponent => Object.freeze({ component_id, min_contract_version });
const phase = (def: Omit<CiPhaseDef, "live_requires_owner_decision">): CiPhaseDef =>
  Object.freeze({
    ...def,
    components: Object.freeze([...def.components]),
    requires_phases: Object.freeze([...def.requires_phases]),
    required_gates: Object.freeze([...def.required_gates].sort()),
    required_components: Object.freeze([...def.required_components].sort((a, b) => (a.component_id < b.component_id ? -1 : a.component_id > b.component_id ? 1 : 0))),
    live_requires_owner_decision: def.max_behavior === "data_context_live"
  });

export const CI_PHASES: readonly CiPhaseDef[] = Object.freeze([
  phase({
    id: "CI-0",
    title_no: "Grensesnittrevisjon",
    components: ["ci.contracts"],
    requires_phases: [],
    required_gates: ["G01", "G02"],
    required_components: [need("core.event-contracts"), need("program.canonical-index")],
    max_behavior: "none"
  }),
  phase({
    id: "CI-1",
    title_no: "Erfaringsregistrering (passiv)",
    components: ["ci.experience-ledger"],
    requires_phases: ["CI-0"],
    required_gates: ["G04", "G05", "G08"],
    required_components: [
      need("core.conversation"),
      need("core.event-transport", "0.2.0"),
      need("core.ledgers"),
      need("core.tasks"),
      need("core.tool-gateway"),
      need("dx.correlation", "0.2.0"),
      need("jx.commitments"),
      need("jx.crm-calls"),
      need("mc.org-authority"),
      need("ua.incidents"),
      need("ua.situations")
    ],
    max_behavior: "passive"
  }),
  phase({
    id: "CI-2",
    title_no: "Menneskelig kunnskap og konfliktstige",
    components: ["ci.human-knowledge"],
    requires_phases: ["CI-1"],
    required_gates: ["G04", "G08"],
    required_components: [need("jx.control-center"), need("jx.knowledge-gap-workspace"), need("mc.org-authority")],
    max_behavior: "passive"
  }),
  phase({
    id: "CI-3",
    title_no: "Metodelæring over evneregisteret",
    components: ["ci.skill-learning"],
    requires_phases: ["CI-1"],
    required_gates: ["G06", "G07"],
    required_components: [need("ev.capability-registry"), need("ev.eval-lab"), need("ev.evolution-gates"), need("ex.expert-registry")],
    max_behavior: "passive"
  }),
  phase({
    id: "CI-4",
    title_no: "Mønster, årsak og daglig refleksjon",
    components: ["ci.consolidation"],
    requires_phases: ["CI-1"],
    required_gates: ["G06", "G08", "G16"],
    required_components: [need("ev.evolution-gates"), need("jx.impact-ledger")],
    max_behavior: "passive"
  }),
  phase({
    id: "CI-5",
    title_no: "Øving og læringsøkonomi",
    components: ["ci.practice"],
    requires_phases: ["CI-3"],
    required_gates: ["G06", "G12"],
    required_components: [need("core.model-gateway"), need("core.tasks"), need("ev.eval-lab")],
    max_behavior: "sandbox_only"
  }),
  phase({
    id: "CI-6",
    title_no: "Evaluering og promoteringsevidens",
    components: ["ci.skill-learning"],
    requires_phases: ["CI-3", "CI-5"],
    required_gates: ["G04", "G06"],
    required_components: [need("ev.capability-registry"), need("ev.evolution-gates"), need("mc.org-authority")],
    max_behavior: "evidence_only"
  }),
  phase({
    id: "CI-7",
    title_no: "Live gjenbruk med lav risiko",
    components: [],
    requires_phases: ["CI-6"],
    required_gates: ["G05", "G08"],
    required_components: [],
    max_behavior: "data_context_live"
  }),
  phase({
    id: "CI-8",
    title_no: "Hendelseslæring",
    components: ["ci.consolidation"],
    requires_phases: ["CI-1"],
    required_gates: ["G06", "G08", "G10", "G11"],
    required_components: [need("core.watchdog"), need("dx.diagnostic-index"), need("ev.evolution-gates"), need("ua.incidents")],
    max_behavior: "evidence_only"
  }),
  phase({
    id: "CI-9",
    title_no: "Avlæring, tid og komprimering",
    components: ["ci.recall-unlearning"],
    requires_phases: ["CI-1"],
    required_gates: ["G04", "G06", "G07"],
    required_components: [need("core.erasure"), need("ev.evolution-gates"), need("ex.expert-registry"), need("mc.privacy-erasure")],
    max_behavior: "evidence_only"
  }),
  phase({
    id: "CI-10",
    title_no: "Relasjonell læring",
    components: ["ci.relational-learning"],
    requires_phases: ["CI-1"],
    required_gates: ["G05", "G06", "G08"],
    required_components: [need("ev.evolution-gates"), need("jx.crm-calls"), need("ua.comms"), need("ua.conversation-graph")],
    max_behavior: "evidence_only"
  }),
  phase({
    id: "CI-11",
    title_no: "Domenemestring (kun simulering)",
    components: [],
    requires_phases: ["CI-7", "CI-9"],
    required_gates: ["G04", "G06", "G12"],
    required_components: [],
    max_behavior: "simulation_only"
  })
]);

const PHASE_BY_ID: ReadonlyMap<string, CiPhaseDef> = new Map(CI_PHASES.map((p) => [p.id, p]));

/** Fasedefinisjonen for en id (Map-oppslag: `constructor`/`__proto__` er aldri faser), ellers undefined. */
export function ciPhaseDef(id: unknown): CiPhaseDef | undefined {
  return typeof id === "string" ? PHASE_BY_ID.get(id) : undefined;
}

const semverParts = (v: string): number[] => v.split(".").map((n) => Number(n));
function semverGreater(a: string, b: string): boolean {
  const x = semverParts(a);
  const y = semverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

export interface CiPhaseClosure {
  /** Fasen og alle forutgående faser (transitivt), i fasenes rekkefølge. */
  readonly phases: readonly CiPhaseId[];
  /** Alle påkrevde oppstrøms-porter (sortert). */
  readonly gates: readonly string[];
  /** Alle påkrevde oppstrøms-komponenter med den HØYESTE minsteversjonen i lukkingen (sortert på id). */
  readonly components: readonly CiRequiredComponent[];
}

/**
 * Fasen og alt den hviler på, transitivt, over en GITT fasetabell (testsøm for versjonsregelen «høyeste minsteversjon per komponent»: den virkelige tabellen har ingen komponent med to ulike minsteversjoner). Fasene kommer i tabellens
 * rekkefølge. En ukjent fase gir en tom lukking. Ren. Produksjonskoden bruker `ciPhaseClosure`.
 */
export function ciPhaseClosureOver(table: readonly CiPhaseDef[], id: unknown): CiPhaseClosure {
  const byId = new Map<string, CiPhaseDef>(table.map((p) => [p.id, p]));
  const start = typeof id === "string" ? byId.get(id) : undefined;
  if (start === undefined) return Object.freeze({ phases: Object.freeze([] as CiPhaseId[]), gates: Object.freeze([] as string[]), components: Object.freeze([] as CiRequiredComponent[]) });
  const seen = new Set<string>();
  const visit = (p: CiPhaseDef): void => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    for (const r of p.requires_phases) {
      const next = byId.get(r);
      if (next !== undefined) visit(next);
    }
  };
  visit(start);
  const phases = table.filter((p) => seen.has(p.id));
  const gates = new Set<string>();
  const components = new Map<string, string>();
  for (const p of phases) {
    for (const g of p.required_gates) gates.add(g);
    for (const c of p.required_components) {
      const current = components.get(c.component_id);
      if (current === undefined || semverGreater(c.min_contract_version, current)) components.set(c.component_id, c.min_contract_version);
    }
  }
  return Object.freeze({
    phases: Object.freeze(phases.map((p) => p.id)),
    gates: Object.freeze([...gates].sort()),
    components: Object.freeze([...components].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([component_id, min_contract_version]) => need(component_id, min_contract_version)))
  });
}

/** Fasen og alt den hviler på, transitivt. En ukjent fase gir en tom lukking. Ren. */
export function ciPhaseClosure(id: CiPhaseId): CiPhaseClosure {
  return ciPhaseClosureOver(CI_PHASES, id);
}

export type CiPhaseState = "NOT_READY" | "BLOCKED" | "DEGRADED" | "READY_FOR_OWNER_DECISION";
export type CiReadinessProblem = "unknown_phase" | "unreadable_input";

export interface CiPhaseReadiness {
  readonly phase: string;
  /** ALLTID `false`: funksjonen kan aldri aktivere noe. Aktivering er en navngitt eierbeslutning. */
  readonly activation_decision: false;
  readonly state: CiPhaseState;
  /** Fasen og forutgående faser som er vurdert (tom for en ukjent fase). */
  readonly phases_checked: readonly CiPhaseId[];
  /** Porter som ikke står som PASS (OPEN, manglende eller ugyldig verdi). */
  readonly missing_gates: readonly string[];
  readonly failed_gates: readonly string[];
  /** Komponenter hvis kontrakt er endret etter evidensen (fingeravtrykket stemmer ikke). */
  readonly degraded_components: readonly string[];
  /** Komponenter det ikke finnes opplysning om (ikke `true` eller `false`). */
  readonly unverified_components: readonly string[];
  readonly problems: readonly CiReadinessProblem[];
  readonly note_no: string;
}

const NOTES: Readonly<Record<CiPhaseState, string>> = Object.freeze({
  READY_FOR_OWNER_DECISION: "Klar for eierens beslutning. Funksjonen aktiverer aldri noe: aktivering er en navngitt eierbeslutning, og live atferd er begrenset til data-/kontekstnivå.",
  NOT_READY: "Ikke klar: porter mangler, eller fingeravtrykk er ikke bekreftet. Ingenting aktiveres.",
  BLOCKED: "Blokkert: minst én påkrevd port står som FAIL. Ingenting aktiveres.",
  DEGRADED: "Degradert: en kontrakt er endret etter evidensen. Fasen må re-testes og porten registreres på nytt før den kan vurderes igjen. Ingenting aktiveres."
});

const ownValue = (record: unknown, key: string): unknown => {
  if (typeof record !== "object" || record === null) return undefined;
  return Object.prototype.hasOwnProperty.call(record, key) ? (record as Record<string, unknown>)[key] : undefined;
};

function result(phase: string, state: CiPhaseState, parts: Partial<Omit<CiPhaseReadiness, "phase" | "activation_decision" | "state" | "note_no">>, problems: readonly CiReadinessProblem[] = []): CiPhaseReadiness {
  const list = <T extends string>(items: readonly T[] | undefined): readonly T[] => Object.freeze([...(items ?? [])]);
  return Object.freeze({
    phase,
    activation_decision: false as const,
    state,
    phases_checked: list(parts.phases_checked),
    missing_gates: list(parts.missing_gates),
    failed_gates: list(parts.failed_gates),
    degraded_components: list(parts.degraded_components),
    unverified_components: list(parts.unverified_components),
    problems: list(problems),
    note_no: NOTES[state]
  });
}

/**
 * Er en fase klar for eierens beslutning? `gateStatuses` = EFFEKTIV status per G-id (`PASS`/`OPEN`/`FAIL`; alt annet teller som ikke-PASS); `fingerprintsMatch` = per komponent-id om kontraktfingeravtrykket fortsatt stemmer med evidensens
 * øyeblikksbilde (`true`), ikke stemmer (`false`), eller er ukjent (utelatt). Svaret har ALLTID `activation_decision: false`. Prioritet: FAIL gir BLOCKED; manglende port gir NOT_READY; en endret kontrakt gir DEGRADED når portene ellers er PASS;
 * ukjent fingeravtrykk gir NOT_READY. Ren; kaster aldri (en ukjent fase eller et uleselig objekt gir NOT_READY med en problemkode).
 */
export function ciPhaseReadiness(phase: unknown, gateStatuses: unknown, fingerprintsMatch: unknown): CiPhaseReadiness {
  const label = typeof phase === "string" ? phase.slice(0, 16) : "";
  const def = ciPhaseDef(phase);
  if (def === undefined) return result(label, "NOT_READY", {}, ["unknown_phase"]);
  try {
    const closure = ciPhaseClosure(def.id);
    const failed = closure.gates.filter((g) => ownValue(gateStatuses, g) === "FAIL");
    const missing = closure.gates.filter((g) => ownValue(gateStatuses, g) !== "PASS" && ownValue(gateStatuses, g) !== "FAIL");
    const degraded = closure.components.filter((c) => ownValue(fingerprintsMatch, c.component_id) === false).map((c) => c.component_id);
    const unverified = closure.components.filter((c) => ownValue(fingerprintsMatch, c.component_id) !== true && ownValue(fingerprintsMatch, c.component_id) !== false).map((c) => c.component_id);
    const state: CiPhaseState = failed.length > 0 ? "BLOCKED" : missing.length > 0 ? "NOT_READY" : degraded.length > 0 ? "DEGRADED" : unverified.length > 0 ? "NOT_READY" : "READY_FOR_OWNER_DECISION";
    return result(def.id, state, { phases_checked: closure.phases, missing_gates: missing, failed_gates: failed, degraded_components: degraded, unverified_components: unverified });
  } catch {
    // Et inndataobjekt som kaster ved lesing er aldri bevis på noe.
    return result(def.id, "NOT_READY", {}, ["unreadable_input"]);
  }
}
