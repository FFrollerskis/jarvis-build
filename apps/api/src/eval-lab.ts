// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { z } from "zod";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import {
  ComparisonRefInputSchema,
  CreateTaskInputSchema,
  EmptyInputSchema,
  IntakeTaskInputSchema,
  OpenComparisonInputSchema,
  RecordLabelInputSchema,
  RecordVerdictInputSchema,
  RetireTaskInputSchema,
  RevealOutputsInputSchema,
  ReviseTaskInputSchema,
  RunRefInputSchema,
  RunSuiteInputSchema,
  SetBudgetInputSchema,
  SuiteRefInputSchema,
  type EvalActor,
  type EvalLabService
} from "@jarvis/eval-lab";
import { ownerStepUpDenial, type ToolDefinition, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";

/**
 * WP-EV4: eierens vei inn i eval-laboratoriet, som verktøyet `eval_lab` (registreres KUN med `JARVIS_EV_EVAL_RUNS=on`, se `eval-lab-wiring.ts`).
 *
 * Alt går gjennom ToolGateway (policy, frys, revisjon). Verktøyet er eierens (`owner_only`) og transporten sjekker i tillegg eier, egen tenant og ingen delegasjon; alt som skriver krever enhetssignert
 * eier-økt (`step_up_required`). Verktøyet står på INGEN modellflate (`FORBIDDEN_MODEL_TOOL_IDS`): en modell kan aldri merke, dømme, kjøre eller lese eval-innholdet. Se docs/runbooks/WPEV4_EVAL_LAB.md.
 */
export const EVAL_TOOL_ID = "eval_lab";

/** Kjøringene behandles i porsjoner (`DEFAULT_SLICE_MS`); fristen rommer én porsjon og ett tregt lokalt modellkall. */
export const EVAL_RUN_TIMEOUT_MS = 180_000;

interface ActionSpec {
  readonly capability: "A" | "B" | "C";
  readonly schema: z.ZodTypeAny;
  readonly description: string;
  readonly rate: number;
  readonly rollback: string;
  /** Utelatt = en lik gjentakelse har samme virkning (handlingen er enten ren lesing eller avviser gjentakelsen). */
  readonly repeat?: ToolDefinition["repeat_effect"];
  /** Svaret kan inneholde modellsvar eller oppgavetekst hentet fra jobber: merkes ubetrodd. */
  readonly untrusted?: true;
  readonly run: (service: EvalLabService, actor: EvalActor, parameters: Record<string, JsonValue>, signal: AbortSignal | undefined) => Promise<unknown>;
}

const READ = { capability: "A" as const, rate: 30, rollback: "ingen (lesing)" };
const APPEND = "append-only historikk: en ny versjon eller etikett retter en feil";

export const EVAL_ACTIONS: Readonly<Record<string, ActionSpec>> = Object.freeze({
  list_tasks: { ...READ, schema: SuiteRefInputSchema, description: "Oppgavene i gullstandarden (nøkkel, kategori, sensitivitet, holdout/anker - uten oppgavetekst).", run: (s, a, p) => s.listTasks(a, p) },
  get_suite: { ...READ, schema: SuiteRefInputSchema, untrusted: true, description: "Hele suiten: oppgavetekst, sjekker, fasitsvar og versjonshistorikk.", run: (s, a, p) => s.getSuite(a, p) },
  list_runs: { ...READ, schema: EmptyInputSchema, description: "De siste kjøringene (modell, status, antall oppgaver).", run: (s, a) => s.listRuns(a) },
  get_report: { ...READ, schema: RunRefInputSchema, description: "Rapport for én kjøring: kvalitet, feilrate, forsinkelse, tokens, kostnad i NOK, sikkerhetsfunn og budsjett (svarene skjules i blind vurdering).", run: (s, a, p) => s.getReport(a, p) },
  get_budget: { ...READ, schema: EmptyInputSchema, description: "Kostnadstaket for eval-kjøringer og forbruket i dag.", run: (s, a) => s.getBudget(a) },
  get_comparison: { ...READ, schema: ComparisonRefInputSchema, untrusted: true, description: "En sammenligning: åpen viser X- og Y-svarene uten å si hvem som er hvem; dømt viser utfallet og fordelingen.", run: (s, a, p) => s.getComparison(a, p) },
  create_task: { capability: "B", schema: CreateTaskInputSchema, rate: 30, rollback: APPEND, repeat: { deduped_by: ["task_key"] }, description: "Legg en ny oppgave i gullstandarden (uten oppgitt sensitivitet behandles den som hemmelig og går bare til lokale modeller).", run: (s, a, p) => s.createTask(a, p) },
  intake_task: { capability: "B", schema: IntakeTaskInputSchema, rate: 30, rollback: APPEND, repeat: { deduped_by: ["task_key"] }, description: "Ta ÉN ferdig jobb inn som oppgave (din uttrykkelige handling; innholdet hemmelighets-skannes og klassifiseres først).", run: (s, a, p) => s.intakeTask(a, p) },
  revise_task: { capability: "B", schema: ReviseTaskInputSchema, rate: 30, rollback: APPEND, repeat: { deduped_by: ["task_key"] }, description: "Ny versjon av en oppgave. En svekkelse (lettere suite) krever approve_weakening.", run: (s, a, p) => s.reviseTask(a, p) },
  retire_task: { capability: "B", schema: RetireTaskInputSchema, rate: 30, rollback: APPEND, repeat: { deduped_by: ["task_key"] }, description: "Pensjoner en oppgave fra nye kjøringer (historikken beholdes; krever begrunnelse og godkjenning av svekkelsen).", run: (s, a, p) => s.retireTask(a, p) },
  set_budget: { capability: "C", schema: SetBudgetInputSchema, rate: 10, rollback: "sett et nytt tak", repeat: { deduped_by: ["per_run_nok", "per_day_nok"] }, description: "Sett kostnadstaket i NOK per kjøring og per døgn. Uten tak kjøres ingen betalte modeller.", run: (s, a, p) => s.setBudget(a, p) },
  run_suite: { capability: "B", schema: RunSuiteInputSchema, rate: 10, rollback: "ingen (kjøringen er historikk); brukt budsjett er brukt", repeat: { deduped_by: ["request_id"] }, description: "Kjør suiten mot én modell. Sensitive oppgaver går aldri til en sky-modell; kostnaden reserveres før hvert kall.", run: (s, a, p, signal) => s.runSuite(a, p, signal) },
  continue_run: { capability: "B", schema: RunRefInputSchema, rate: 30, rollback: "ingen (kjøringen er historikk); brukt budsjett er brukt", repeat: { deduped_by: ["run_id"] }, description: "Fortsett en delvis kjøring (neste porsjon).", run: (s, a, p, signal) => s.continueRun(a, p, signal) },
  reveal_outputs: { capability: "B", schema: RevealOutputsInputSchema, rate: 30, rollback: "ingen (kjøringen kan ikke brukes blindt etterpå)", repeat: { deduped_by: ["run_id"] }, untrusted: true, description: "Vis svarene i en kjøring for merking (kjøringen kan deretter ikke inngå i en blind sammenligning).", run: (s, a, p) => s.revealOutputs(a, p) },
  open_comparison: { capability: "B", schema: OpenComparisonInputSchema, rate: 30, rollback: "ingen (åpen sammenligning kan dømmes)", repeat: { deduped_by: ["current_run_id", "candidate_run_id"] }, untrusted: true, description: "Start en blind A/B mellom to kjøringer av samme suite.", run: (s, a, p) => s.openComparison(a, p) },
  record_label: { capability: "B", schema: RecordLabelInputSchema, rate: 120, rollback: APPEND, repeat: "new_effect", description: "Merk et fasitsvar eller en menneskelig vurdering (append-only).", run: (s, a, p) => s.recordLabel(a, p) },
  record_verdict: { capability: "B", schema: RecordVerdictInputSchema, rate: 30, rollback: "ingen (dommen skrives én gang)", repeat: { deduped_by: ["comparison_id"] }, description: "Skriv den blinde dommen (én gang); først da avsløres hvilken side som var kandidaten.", run: (s, a, p) => s.recordVerdict(a, p) }
});

export const EVAL_QUERY_ACTIONS: readonly string[] = Object.freeze(Object.entries(EVAL_ACTIONS).filter(([, s]) => s.capability === "A").map(([name]) => name));
export const EVAL_MUTATE_ACTIONS: readonly string[] = Object.freeze(Object.entries(EVAL_ACTIONS).filter(([, s]) => s.capability !== "A").map(([name]) => name));

export interface EvalOwner {
  readonly person_id: string;
  readonly tenant_ids: readonly string[];
}

export class EvalLabTransport implements ToolTransport {
  constructor(
    private readonly service: EvalLabService,
    private readonly owner: EvalOwner
  ) {}

  private actor(identity: IdentityContext, spec: ActionSpec): EvalActor {
    // Gatewayen håndhever det samme (owner_only/step_up_required), men bare med eier-bindingen aktiv: transporten lukker hullet uansett hvordan den er koblet.
    if (identity.person_id !== this.owner.person_id || !this.owner.tenant_ids.includes(identity.tenant_id) || identity.delegation_id !== undefined) throw new Error("eval_lab_owner_required");
    if (spec.capability !== "A" && ownerStepUpDenial(identity) !== undefined) throw new Error("eval_lab_step_up_required");
    return { tenant_id: identity.tenant_id, person_id: identity.person_id, memory_space_id: identity.memory_space_id, session_id: identity.session_id };
  }

  async invoke(action: string, parameters: Record<string, JsonValue>, _credential: string, context?: ToolInvocationContext, signal?: AbortSignal): Promise<{ data?: JsonValue }> {
    const identity = context?.identity;
    if (!identity) throw new Error("eval_lab_missing_invocation_context");
    const spec = Object.hasOwn(EVAL_ACTIONS, action) ? EVAL_ACTIONS[action] : undefined;
    if (spec === undefined) throw new Error("eval_lab_unknown_action");
    return { data: (await spec.run(this.service, this.actor(identity, spec), parameters, signal)) as JsonValue };
  }
}

export function evalLabToolDefinitions(transport: EvalLabTransport): ToolDefinition[] {
  return Object.entries(EVAL_ACTIONS).map(([action, spec]) => ({
    tool_id: EVAL_TOOL_ID,
    action,
    description: spec.description,
    input_schema: spec.schema as unknown as z.ZodType<Record<string, JsonValue>>,
    capability_class: spec.capability,
    scopes: spec.capability === "A" ? ["eval_lab.read"] : ["eval_lab.write"],
    reversible: true,
    rollback_procedure: spec.rollback,
    idempotent_external: true,
    ...(spec.repeat !== undefined ? { repeat_effect: spec.repeat } : {}),
    timeout_ms: action === "run_suite" || action === "continue_run" ? EVAL_RUN_TIMEOUT_MS : 30_000,
    rate_limit_per_minute: spec.rate,
    credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN",
    output_trust: spec.untrusted === true ? ("untrusted" as const) : ("internal" as const),
    owner_only: true,
    ...(spec.capability !== "A" ? { step_up_required: true } : {}),
    transport
  }));
}
