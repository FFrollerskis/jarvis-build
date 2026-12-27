import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CI_CORRECTION_CONFIRMATIONS,
  CI_CORRECTION_SCOPES,
  CI_EVENT_CATALOG,
  CI_EVENT_TYPES,
  CI_INCIDENT_SEVERITIES,
  CI_OUTCOME_STATES,
  CI_RISK_CLASSES,
  CI_SITUATION_STAGES,
  CapabilityClassSchema,
  CorrectionReceivedPayloadSchema,
  EVENT_TYPE_REGISTRY,
  MemorySpaceSchema,
  TaskCompletedPayloadSchema,
  type CiEventEntry
} from "@jarvis/contracts";
import { loadProgramData } from "../../../packages/contracts/src/program/fs-loader.ts";
import type { ComponentShard } from "../../../packages/contracts/src/program/schema.ts";

/**
 * WP-CI0 K2 (repo-vakt): PARITET mellom hendelseskatalogen (`CI_EVENT_CATALOG`) og programindeksen. Katalogen er CI0s konsumentvisning av de 20 App B-navnene; eierskapet bor i `events_out`/`events_in` i `config/program/components/*.json`.
 * Hver kolonne som katalogen påstår (eier, konsumenter, rolle, kontraktreferanse) MÅ stemme med skjervene, begge veier, ellers kan to sannheter drive fra hverandre. Reglene ligger i `parityProblems` (ren funksjon) og har selvtester mot endrede
 * skjerver: «ingen avvik» ville ellers vært sant også med en ødelagt regel. Samme fil pinner DX1-konformitetsdekningen (en produsent som registrerer en ny typed type krever en konformitetstest her) og enum-pariteten mot migrasjonene og DX1.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const data = loadProgramData(ROOT);
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const pushTo = (map: Map<string, string[]>, key: string, value: string): void => {
  map.set(key, [...(map.get(key) ?? []), value]);
};

/** Alle avvik mellom katalogen og skjervene, som `kode:type`-strenger (sortert). Tom liste = paritet. */
function parityProblems(catalog: readonly CiEventEntry[], shards: readonly ComponentShard[]): string[] {
  const problems: string[] = [];
  const outBy = new Map<string, string[]>();
  const inBy = new Map<string, string[]>();
  for (const s of shards) {
    for (const e of s.events_out) pushTo(outBy, e.type, s.component_id);
    for (const e of s.events_in) pushTo(inBy, e.type, s.component_id);
  }
  const catalogued = new Set<string>(catalog.map((e) => e.type));
  for (const entry of catalog) {
    const owners = outBy.get(entry.type) ?? [];
    if (owners.length === 0) problems.push(`no_owner:${entry.type}`);
    else if (owners.length > 1) problems.push(`multi_owner:${entry.type}`);
    else if (owners[0] !== entry.owner_component) problems.push(`owner_mismatch:${entry.type}`);
    const holders = [...(inBy.get(entry.type) ?? [])].sort();
    if (JSON.stringify(holders) !== JSON.stringify([...entry.consumers].sort())) problems.push(`consumers_mismatch:${entry.type}`);
    // HF6 eier akkurat de hendelsene den selv produserer; alt annet eies av en annen plan.
    if ((entry.role === "produced") !== entry.owner_component.startsWith("ci.")) problems.push(`role_mismatch:${entry.type}`);
    if (entry.kind === "reference") {
      const declared = shards.find((s) => s.component_id === entry.owner_component)?.events_out.find((e) => e.type === entry.type);
      if (declared?.contract_ref !== entry.contract_ref) problems.push(`contract_ref_mismatch:${entry.type}`);
    }
  }
  // Omvendt: en ci.*-skjerv produserer bare katalogens `produced`-typer og leser bare katalogiserte typer (ingen hendelse uten konsument-minimum).
  for (const s of shards.filter((x) => x.component_id.startsWith("ci."))) {
    for (const e of s.events_out) if (!catalog.some((c) => c.type === e.type && c.role === "produced" && c.owner_component === s.component_id)) problems.push(`ci_emits_uncatalogued:${s.component_id}:${e.type}`);
    for (const e of s.events_in) if (!catalogued.has(e.type)) problems.push(`ci_reads_uncatalogued:${s.component_id}:${e.type}`);
  }
  return problems.sort();
}

const cloneShards = (): ComponentShard[] => structuredClone(data.components);
const shardOf = (list: ComponentShard[], id: string): ComponentShard => {
  const s = list.find((x) => x.component_id === id);
  if (s === undefined) throw new Error(`skjerv mangler: ${id}`);
  return s;
};
const plannedOut = (type: string): ComponentShard["events_out"][number] => ({ type, schema_version: null, status: "planned", idempotency: null, contract_ref: null });

describe("K2 katalogparitet: katalogen mot events_out/events_in i programindeksen", () => {
  it("katalogen har de 20 App B-navnene i fast rekkefølge, uten duplikater, og hver oppføring har en type fra listen", () => {
    expect(CI_EVENT_TYPES).toHaveLength(20);
    expect(CI_EVENT_CATALOG.map((e) => e.type)).toEqual([...CI_EVENT_TYPES]);
    expect(new Set(CI_EVENT_TYPES).size).toBe(20);
  });

  it("hver type har nøyaktig én eier i indeksen, og eier, konsumenter, rolle og kontraktreferanse stemmer med katalogen (ingen avvik, begge veier)", () => {
    expect(parityProblems(CI_EVENT_CATALOG, data.components)).toEqual([]);
  });

  it("HF6 produserer nøyaktig to hendelser (KnowledgeNeeded, EvalRequested); alle andre App B-typer eies av andre planer, og ci.contracts har ingen events_out", () => {
    const produced = CI_EVENT_CATALOG.filter((e) => e.role === "produced");
    expect(produced.map((e) => e.type).sort()).toEqual(["EvalRequested", "KnowledgeNeeded"]);
    for (const e of CI_EVENT_CATALOG.filter((x) => x.role !== "produced")) expect(e.owner_component.startsWith("ci."), e.type).toBe(false);
    expect(data.components.find((c) => c.component_id === "ci.contracts")?.events_out).toEqual([]);
    const ciOut = data.components.filter((c) => c.component_id.startsWith("ci.")).flatMap((c) => c.events_out.map((e) => `${c.component_id}:${e.type}`)).sort();
    expect(ciOut).toEqual(["ci.human-knowledge:KnowledgeNeeded", "ci.skill-learning:EvalRequested"]);
  });

  it("OperationalGateChanged er kun en referanse (ingen skjema, ingen konsumenter): kontrakten ligger i program/gate-events.ts og filen finnes", () => {
    const entry = CI_EVENT_CATALOG.find((e) => e.type === "OperationalGateChanged");
    expect(entry?.kind).toBe("reference");
    expect(entry?.consumers).toEqual([]);
    expect(entry !== undefined && entry.kind === "reference" && existsSync(join(ROOT, entry.contract_ref))).toBe(true);
  });

  it("selvtest: en endret skjerv feller akkurat sin regel (ellers er paritetsvakten vakuøs)", () => {
    const run = (mutate: (list: ComponentShard[]) => void): string[] => {
      const list = cloneShards();
      mutate(list);
      return parityProblems(CI_EVENT_CATALOG, list);
    };
    expect(run(() => undefined)).toEqual([]);
    // Eieren mister hendelsen.
    expect(run((l) => { const s = shardOf(l, "core.event-transport"); s.events_out = s.events_out.filter((e) => e.type !== "TaskCompleted"); })).toEqual(["no_owner:TaskCompleted"]);
    // En annen skjerv hevder samme hendelse.
    expect(run((l) => { shardOf(l, "jx.commitments").events_out.push(plannedOut("TaskCompleted")); })).toEqual(["multi_owner:TaskCompleted"]);
    // Eierskapet flyttes til en annen skjerv.
    expect(run((l) => { const s = shardOf(l, "ev.eval-lab"); s.events_out = s.events_out.filter((e) => e.type !== "EvaluationCompleted"); shardOf(l, "ev.evolution-gates").events_out.push(plannedOut("EvaluationCompleted")); })).toEqual(["owner_mismatch:EvaluationCompleted"]);
    // Læringslaget tar over en hendelse som tilhører en annen plan: eierskift og en ukatalogisert produsent.
    expect(run((l) => { const s = shardOf(l, "jx.crm-calls"); s.events_out = s.events_out.filter((e) => e.type !== "CRMOutcome"); shardOf(l, "ci.experience-ledger").events_out.push(plannedOut("CRMOutcome")); })).toEqual(["ci_emits_uncatalogued:ci.experience-ledger:CRMOutcome", "owner_mismatch:CRMOutcome"]);
    // En konsument forsvinner, og en ny dukker opp.
    expect(run((l) => { const s = shardOf(l, "ci.experience-ledger"); s.events_in = s.events_in.filter((e) => e.type !== "TaskCompleted"); })).toEqual(["consumers_mismatch:TaskCompleted"]);
    expect(run((l) => { shardOf(l, "ci.recall-unlearning").events_in.push({ type: "ProgramContractMismatch" }); })).toEqual(["consumers_mismatch:ProgramContractMismatch"]);
    // En ci.*-skjerv begynner å lese en hendelse katalogen ikke kjenner: det finnes intet konsument-minimum for den.
    expect(run((l) => { shardOf(l, "ci.practice").events_in.push({ type: "UkjentHendelse" }); })).toEqual(["ci_reads_uncatalogued:ci.practice:UkjentHendelse"]);
    // En ci.*-skjerv begynner å sende en hendelse katalogen ikke kjenner.
    expect(run((l) => { shardOf(l, "ci.practice").events_out.push(plannedOut("UkjentHendelse")); })).toEqual(["ci_emits_uncatalogued:ci.practice:UkjentHendelse"]);
    // Referansen til gate-hendelsen flytter seg.
    expect(run((l) => { const e = shardOf(l, "program.operational-gates").events_out.find((x) => x.type === "OperationalGateChanged"); if (e !== undefined) e.contract_ref = "packages/contracts/src/event-types.ts"; })).toEqual(["contract_ref_mismatch:OperationalGateChanged"]);
    // En produsert hendelse (KnowledgeNeeded) mister konsumenten sin hos JX.
    expect(run((l) => { const s = shardOf(l, "jx.knowledge-gap-workspace"); s.events_in = s.events_in.filter((e) => e.type !== "KnowledgeNeeded"); })).toEqual(["consumers_mismatch:KnowledgeNeeded"]);
  });

  it("selvtest: en katalog som selv er usammenhengende (feil rolle for eieren, feil kontraktreferanse, ny eier) feller rolle-, referanse- og eierreglene mot de uendrede skjervene", () => {
    const mutatedCatalog = (type: string, patch: Record<string, unknown>): CiEventEntry[] => CI_EVENT_CATALOG.map((e) => (e.type === type ? ({ ...e, ...patch } as CiEventEntry) : e));
    // En konsumert hendelse som katalogen plasserer hos en ci.*-eier.
    expect(parityProblems(mutatedCatalog("TaskCompleted", { owner_component: "ci.experience-ledger" }), data.components)).toEqual(["owner_mismatch:TaskCompleted", "role_mismatch:TaskCompleted"]);
    // En produsert hendelse som katalogen hevder er konsumert.
    expect(parityProblems(mutatedCatalog("KnowledgeNeeded", { role: "consumed" }), data.components)).toEqual(["ci_emits_uncatalogued:ci.human-knowledge:KnowledgeNeeded", "role_mismatch:KnowledgeNeeded"]);
    // Referansens kontraktsti peker et annet sted enn skjervens.
    expect(parityProblems(mutatedCatalog("OperationalGateChanged", { contract_ref: "packages/contracts/src/event-types.ts" }), data.components)).toEqual(["contract_ref_mismatch:OperationalGateChanged"]);
    // En katalog uten en type feller ikke paritetsregelen, men pinnen på 20 navn i første test; her sjekker vi at en fjernet oppføring heller ikke gir støy fra de andre.
    expect(parityProblems(CI_EVENT_CATALOG.filter((e) => e.type !== "RuntimeBaselineChanged"), data.components)).toEqual([]);
  });
});

describe("K2 konformitetsdekning: hvem som har skrevet produsentkontrakten, og at CI0 har testen", () => {
  /** Typene DX1 har registrert som typed (produsentkontrakt finnes), og konformitetstesten for hver (produsentkontrakt mot CI0s konsument-minimum). En ny typed type fra en annen plan krever en ny test og en bevisst endring her. */
  const CONFORMANCE_TESTS: Record<string, string> = {
    CommitmentClosed: "packages/contracts/test/wpjx3a-commitment-events.test.ts",
    CorrectionReceived: "packages/contracts/test/wpci0-conformance.test.ts",
    ReminderMissed: "packages/contracts/test/wpjx3a-commitment-events.test.ts",
    TaskCompleted: "packages/contracts/test/wpci0-conformance.test.ts"
  };
  const CONFORMANCE_COVERED = Object.keys(CONFORMANCE_TESTS).sort();

  it("de typede App B-typene i DX1-registeret er nøyaktig de som er dekket av konformitetstestene, og hver testfil omtaler sin type", () => {
    const typed = CI_EVENT_TYPES.filter((t) => EVENT_TYPE_REGISTRY.get(t)?.kind === "typed").sort();
    expect(typed).toEqual(CONFORMANCE_COVERED);
    for (const [type, file] of Object.entries(CONFORMANCE_TESTS)) expect(read(file).split(type).length - 1, type).toBeGreaterThanOrEqual(3);
  });

  it("en hendelse står som registrert hos DX1 hvis og bare hvis eier-skjerven har gått forbi `planned`; kontraktfilen finnes, og registerets eier er katalogens eier", () => {
    for (const entry of CI_EVENT_CATALOG) {
      const declared = data.components.find((c) => c.component_id === entry.owner_component)?.events_out.find((e) => e.type === entry.type);
      expect(declared, entry.type).toBeDefined();
      expect(declared?.status !== "planned", `${entry.type}: ${String(declared?.status)} mot registeret`).toBe(EVENT_TYPE_REGISTRY.has(entry.type));
      if (declared !== undefined && declared.status !== "planned") {
        expect(declared.contract_ref !== null && existsSync(join(ROOT, declared.contract_ref)), `${entry.type}: ${String(declared.contract_ref)}`).toBe(true);
        expect(EVENT_TYPE_REGISTRY.ownerOf(entry.type), entry.type).toBe(entry.owner_component);
      }
    }
  });

  it("selvtest: en ny typed type i registeret uten konformitetsdekning ville blitt oppdaget (settet av typede typer er ikke tomt, og dekningen er ikke et supersett)", () => {
    const typed = CI_EVENT_TYPES.filter((t) => EVENT_TYPE_REGISTRY.get(t)?.kind === "typed");
    expect(typed.length).toBe(4);
    const withExtra = [...typed, "CapabilityStateChanged"].sort();
    expect(withExtra).not.toEqual(CONFORMANCE_COVERED);
    expect(typed.filter((t) => !CONFORMANCE_COVERED.includes(t))).toEqual([]);
  });
});

describe("K3 enum-paritet: kontraktenes lukkede ordforråd mot migrasjonene og DX1", () => {
  /** Verdiene i `CHECK (kolonne IN ('a','b',...))`, i rekkefølge (første forekomst); null hvis kolonnen ikke har en slik CHECK. */
  function checkList(sql: string, column: string): string[] | null {
    const match = new RegExp(`CHECK\\s*\\(\\s*${column}\\s+IN\\s*\\(([^)]*)\\)\\s*\\)`).exec(sql);
    if (match === null) return null;
    return [...(match[1] as string).matchAll(/'([^']*)'/g)].map((m) => m[1] as string);
  }

  it("hjelperen leser CHECK-lister (selvtest): flerlinjet, med og uten mellomrom, og null når kolonnen ikke har noen", () => {
    expect(checkList("a text\n  CHECK (stage_after IN ('x','y', 'z'))", "stage_after")).toEqual(["x", "y", "z"]);
    expect(checkList("CHECK(  col   IN ( 'a' ) )", "col")).toEqual(["a"]);
    expect(checkList("CHECK (col IN ('a')) CHECK (col IN ('b'))", "col")).toEqual(["a"]);
    expect(checkList("CHECK (annen IN ('a'))", "col")).toBeNull();
    expect(checkList("", "col")).toBeNull();
  });

  it("situasjonstrinnene (CI_SITUATION_STAGES) er nøyaktig CHECK-listen i migrasjon 139, i samme rekkefølge", () => {
    const sql = read("modules/core/src/db/migrations/139_situation_signals.sql");
    expect(checkList(sql, "stage_after")).toEqual([...CI_SITUATION_STAGES]);
  });

  it("alvorlighetsgradene (CI_INCIDENT_SEVERITIES) og minneområdene (MemorySpaceSchema) er nøyaktig CHECK-listene i migrasjon 036", () => {
    const sql = read("modules/core/src/db/migrations/036_incidents.sql");
    expect(checkList(sql, "severity")).toEqual([...CI_INCIDENT_SEVERITIES]);
    expect(checkList(sql, "memory_space_id")).toEqual([...MemorySpaceSchema.options]);
  });

  it("risikoklassene (CI_RISK_CLASSES) er A-D som i kapabilitetskontrakten og DX1s TaskCompleted; utfallene (CI_OUTCOME_STATES) er DX1s fem", () => {
    expect([...CI_RISK_CLASSES]).toEqual([...CapabilityClassSchema.options]);
    expect([...CI_RISK_CLASSES]).toEqual([...TaskCompletedPayloadSchema.innerType().shape.risk_class.options]);
    expect([...CI_OUTCOME_STATES]).toEqual([...TaskCompletedPayloadSchema.innerType().shape.outcome.options]);
  });

  it("korreksjonsomfang og bekreftelse (CI_CORRECTION_*) er DX1s CorrectionReceived-ordforråd", () => {
    expect([...CI_CORRECTION_SCOPES]).toEqual([...CorrectionReceivedPayloadSchema.shape.correction_scope.options]);
    expect([...CI_CORRECTION_CONFIRMATIONS]).toEqual([...CorrectionReceivedPayloadSchema.shape.confirmation.options]);
  });
});
