// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { classifyTaskFamily, LEARNING_EXCLUDED_TOOL_KEYS, type DataSensitivity } from "@jarvis/contracts";
import { enterErasureFence, redactForLog, registerSignalDrain, writeAudit, type SignalDrainProc } from "@jarvis/core";
import {
  correctExperience, experienceStats, forgetExperience, getExperience, listExperiences, purgeExpiredExperiences, retentionWindows, runExperienceProjection,
  type ContentVerdicts, type ExperiencePorts, type RetentionWindows, type SignalFacts, type TaskFacts, type ToolFacts
} from "@jarvis/learning";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import { boundedInt, DEFAULT_SIGNAL_LOG_RETENTION_DAYS, isSignalSource, RESTRICTED_DOMAINS, ruleFor, SIGNAL_LOG_RETENTION_BOUNDS } from "@jarvis/situations";
import { holdsRestrictedContent, jobSensitivity } from "@jarvis/tasks";
import { inferEffect, isFinancialNamespace, toolDataSensitivity, type Sensitivity, type ToolDefinition } from "@jarvis/tool-gateway";
import { correctionAppender } from "./experience-correction.ts";
import type { ExperienceLedgerApiDeps } from "./experience-ledger-routes.ts";
import { underBrake, type BrakeReader } from "./kill-switch-brake.ts";

/**
 * WP-CI1a (HF6 CI-1): kobler erfaringsregisteret (`@jarvis/learning`) til API-prosessen. Registeret er PASSIVT: det leser kilderader Jarvis allerede har og skriver referanser og lukkede trekk i egne `ci_*`-tabeller.
 * Her bygges PORTENE modulen trenger (verktøy-, jobb- og signalfakta, slettevernet og revisjonen), de to løkkene (prosjektor og opprydding) og eierens innsynsflate. Ingen modell, ingen verktøy, ingen ekstern virkning,
 * ingen fullmakt.
 *
 * AV som standard (`JARVIS_CI_EXPERIENCE`, kun eksakt «true» slår på; en ukjent verdi nekter oppstart). AV er identisk med main: ingen porter, ingen timer, ingen lytter, ingen rute, ingen loggline og ingen databasekall.
 */
export const EXPERIENCE_FLAG = "JARVIS_CI_EXPERIENCE";
export const EXPERIENCE_PROJECTOR_INTERVAL_MS = 300_000;
export const EXPERIENCE_RETENTION_INTERVAL_MS = 21_600_000;
export const EXPERIENCE_DRAIN_DEADLINE_MS = 5_000;
/** Loggen om en hoppet prosjektorrunde dempes til høyst hvert 15. minutt. */
export const EXPERIENCE_BRAKE_LOG_EVERY_MS = 900_000;
const OFF_FLAG_VALUES: readonly string[] = Object.freeze(["", "off", "false", "0", "no", "disabled"]);

/** Kun eksakt «true» slår på; usatt, tom, off, false, 0, no og disabled er av. Alt annet nekter oppstart (verdien gjengis aldri). */
export function parseExperienceFlag(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env["JARVIS_CI_EXPERIENCE"];
  if (raw === "true") return true;
  if (raw === undefined || OFF_FLAG_VALUES.includes(raw.trim().toLowerCase())) return false;
  throw new Error("ci_experience_flag_invalid: JARVIS_CI_EXPERIENCE har en ukjent verdi (kun «true» slår på; usatt, tom, off og false er av)");
}

const SENSITIVITY_LEVEL: Readonly<Record<Sensitivity, DataSensitivity>> = Object.freeze({
  public: "PUBLIC_OR_LOW_SENSITIVITY",
  private: "PRIVATE",
  business: "BUSINESS_CONFIDENTIAL",
  restricted: "SECRET_RESTRICTED"
});

/**
 * Fakta om et registrert verktøy. `verified_on_success` er True KUN når gatewayen faktisk etterprøver `succeeded`: klasse D med lesing av tilstanden (`preflight_action`) og et predikat eller en slettesjekk.
 * En utgående melding (`class_d_profile`) har kun leverandørens kvittering og regnes ikke som etterprøvd. Finansnavnerom er alltid SECRET_RESTRICTED (utelates).
 */
export function toolFactsOf(definition: ToolDefinition): ToolFacts {
  const verifiedOnSuccess =
    definition.capability_class === "D" &&
    definition.preflight_action !== undefined &&
    definition.class_d_profile !== "outbound_message" &&
    (definition.postcondition_predicate !== undefined || definition.postcondition_target_absent === true);
  return {
    action_class: definition.capability_class,
    effect: inferEffect(definition.tool_id, definition.action),
    data_sensitivity: isFinancialNamespace(definition.tool_id) ? "SECRET_RESTRICTED" : SENSITIVITY_LEVEL[toolDataSensitivity(definition.tool_id, definition.action)],
    verified_on_success: verifiedOnSuccess
  };
}

/** Oppbevaringsvinduene. Situasjonsloggens KONFIGURERTE vindu kan bare gjøre registerets vindu kortere enn kildens eget. Brukes av jobben og av eierens CLI. */
export function experienceRetentionWindows(env: Readonly<Record<string, string | undefined>>): RetentionWindows {
  return retentionWindows(boundedInt(env["JARVIS_SITUATION_LOG_RETENTION_DAYS"], SIGNAL_LOG_RETENTION_BOUNDS.min, SIGNAL_LOG_RETENTION_BOUNDS.max, DEFAULT_SIGNAL_LOG_RETENTION_DAYS));
}

/**
 * Har jobben fått tilgang til et økonomi- eller helseverktøy (`allowed_tools`: `tool_id` gir alle handlingene, `tool_id.action` kun den ene)? Da utelates jobben og kallene under den helt (D-378): det jobben
 * kunne lese kan stå i det den gjorde. Samme verktøyliste som oppgavefamiliene bruker.
 */
function grantsExcludedTool(allowed: unknown): boolean {
  if (!Array.isArray(allowed)) return false;
  return allowed.some((entry: unknown) => {
    if (typeof entry !== "string") return false;
    const [tool, action] = entry.normalize("NFKC").toLowerCase().split(".", 2);
    return (
      LEARNING_EXCLUDED_TOOL_KEYS.some((key) => key === `${tool}.${action}` || (action === undefined && key.startsWith(`${tool}.`))) ||
      classifyTaskFamily({ source: "tool_execution", tool_name: tool, action }).learning_blocks.includes("restricted_domain")
    );
  });
}

/** Fakta utledet av en jobbkontrakt i flukt (kontrakten lagres aldri av registeret). En sensitivitet som ikke kan bestemmes utelates, og da mangler fakta. */
export function taskFactsOf(contract: unknown): TaskFacts {
  if (typeof contract !== "object" || contract === null) return { erased: false, memory_spaces: [] };
  const read = contract as { erased?: unknown; agent_profile?: unknown; allowed_memory_spaces?: unknown; allowed_tools?: unknown };
  if (read.erased === true) return { erased: true, memory_spaces: [] };
  const spaces = Array.isArray(read.allowed_memory_spaces) ? read.allowed_memory_spaces.filter((s): s is string => typeof s === "string") : [];
  let sensitivity: DataSensitivity | undefined;
  try {
    sensitivity = jobSensitivity(contract as Parameters<typeof jobSensitivity>[0]).sensitivity;
  } catch {
    sensitivity = undefined;
  }
  if (grantsExcludedTool(read.allowed_tools)) sensitivity = "SECRET_RESTRICTED";
  return {
    erased: false,
    ...(typeof read.agent_profile === "string" ? { agent_profile: read.agent_profile } : {}),
    memory_spaces: spaces,
    ...(sensitivity !== undefined ? { data_sensitivity: sensitivity } : {})
  };
}

/**
 * Jobbens svar og feiltekst klassifiseres i minnet med samme funksjon som jobblisten og leveringen (`holdsRestrictedContent`); kodejobbens `description` er dens svartekst. Teksten forlater aldri funksjonen:
 * den lagres, logges og returneres ikke. Kan den ikke klassifiseres, regnes jobben som begrenset.
 */
export function jobContentRestrictedOf(job: { result: unknown; last_error: string | null }): boolean {
  try {
    const result = typeof job.result === "object" && job.result !== null ? (job.result as { text?: unknown; restricted?: unknown; description?: unknown }) : null;
    return holdsRestrictedContent({ result, last_error: job.last_error }) || holdsRestrictedContent({ result: { text: result?.description }, last_error: null });
  } catch {
    return true;
  }
}

/** Et signal fra et begrenset domene (helse, syn) utelates helt. En ukjent regel gir ingen sensitivitet (manglende fakta). */
export function signalFactsOf(signal: { source: string; event_type: string; domain: string; memory_space: string }): SignalFacts {
  const rule = isSignalSource(signal.source) ? ruleFor(signal.source, signal.event_type) : undefined;
  if (rule?.restricted === true || RESTRICTED_DOMAINS.has(signal.domain) || RESTRICTED_DOMAINS.has(signal.source)) return { restricted: true };
  if (rule === undefined) return { restricted: false };
  return { restricted: false, data_sensitivity: classifyContentSensitivity({ memory_spaces: [signal.memory_space] }).sensitivity };
}

/** Slettevernet og revisjonen (brukes også av eierens CLI). Revisjonsraden bærer kun tellere og id-er. */
export function experienceWritePorts(): Pick<ExperiencePorts, "fence" | "audit"> {
  return {
    fence: (client, tenantId) => enterErasureFence(client, tenantId),
    audit: async (client, tenantId, event) => {
      await writeAudit(client, { tenant_id: tenantId, person_id: event.actor_person_id ?? "system", ...(event.session_id === undefined ? {} : { session_id: event.session_id }) }, {
        type: event.type,
        ...(event.task_id === undefined ? {} : { task_id: event.task_id }),
        ...(event.trace_id === undefined ? {} : { trace_id: event.trace_id }),
        payload: { ...event.counts, ...(event.experience_id === undefined ? {} : { experience_id: event.experience_id }), ...(event.event_id === undefined ? {} : { event_id: event.event_id }) }
      });
    }
  };
}

export interface ToolLookup {
  get(toolId: string, action: string): ToolDefinition | undefined;
}

export function createExperiencePorts(gateway: ToolLookup): ExperiencePorts {
  return {
    ...experienceWritePorts(),
    toolFacts: (toolId, action) => {
      const definition = gateway.get(toolId, action);
      return definition === undefined ? undefined : toolFactsOf(definition);
    },
    taskFacts: taskFactsOf,
    jobContentRestricted: jobContentRestrictedOf,
    signalFacts: signalFactsOf,
    spaceSensitivity: (space) => classifyContentSensitivity({ memory_spaces: [space] }).sensitivity
  };
}

export interface ExperienceLoop {
  /** Kjører én runde nå; hopper over mens en forrige runde pågår (aldri to samtidig) eller etter `stop`. */
  tick(): Promise<void>;
  /** «Les det som nettopp ble skrevet»: venter på en pågående runde og kjører så en ny (etter `stop` gjør den ingenting). */
  kick(): Promise<void>;
  /** Starter timeren og kjører første runde med en gang. */
  start(): void;
  /** Stopper timeren og venter på en pågående runde. */
  stop(): Promise<void>;
}

export function createExperienceLoop(opts: { intervalMs: number; run: () => Promise<void>; onError: (err: unknown) => void }): ExperienceLoop {
  let inFlight: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = opts.run().catch(opts.onError);
    try {
      await inFlight;
    } finally {
      inFlight = undefined;
    }
  };
  return {
    tick,
    async kick() {
      // En pågående runde kan ha lest hendelsene før de ble committet; vent på den og kjør så en fersk.
      if (inFlight) await inFlight;
      await tick();
    },
    start() {
      if (stopped || timer) return;
      timer = setInterval(() => void tick(), opts.intervalMs);
      timer.unref();
      void tick();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await inFlight;
    }
  };
}

export interface ExperienceLedger {
  api: ExperienceLedgerApiDeps;
  projector: ExperienceLoop;
  retention: ExperienceLoop;
  /** Starter begge løkkene (og registrerer nedstengingen). */
  start(): void;
  stop(): Promise<void>;
}

export interface ExperienceLedgerDeps {
  pool: pg.Pool;
  env: Readonly<Record<string, string | undefined>>;
  gateway: ToolLookup;
  killSwitch: BrakeReader;
  /** Eierens tenant: prosjektoren og oppryddingen arbeider KUN der. */
  tenantId: string;
  log?: (line: Record<string, unknown>) => void;
  proc?: SignalDrainProc;
}

/** Oppstartskoblingen: bygger registeret og STARTER løkkene. `undefined` med flagget av (da skjer ingenting). Kaster ved en ugyldig flaggverdi (oppstarten stopper). */
export function startExperienceLedger(deps: ExperienceLedgerDeps): ExperienceLedger | undefined {
  const ledger = createExperienceLedger(deps);
  ledger?.start();
  return ledger;
}

/** Avslått: `undefined` uten å gjøre noe som helst. Påslått med en ugyldig verdi: kaster. Ingenting kjører før `start()`. */
export function createExperienceLedger(deps: ExperienceLedgerDeps): ExperienceLedger | undefined {
  if (!parseExperienceFlag(deps.env)) return undefined;
  const log = deps.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const ports = createExperiencePorts(deps.gateway);
  const windows = experienceRetentionWindows(deps.env);
  const contentVerdicts: ContentVerdicts = new Map();
  const { pool, tenantId, killSwitch } = deps;

  // Prosjektoren skriver (passivt) i ci_*-tabellene og står under nødbremsen; oppryddingen sletter kun utløpte rader og kjører også med bremsen på.
  const projector = createExperienceLoop({
    intervalMs: EXPERIENCE_PROJECTOR_INTERVAL_MS,
    onError: (err) => log({ msg: "ci_experience_projection_failed", error: redactForLog(err, 200) }),
    run: async () => {
      await underBrake(killSwitch, "experience-ledger-projector", async () => {
        const report = await runExperienceProjection({ pool, tenantId, ports, windows, contentVerdicts });
        if (Object.values(report).some((n) => n > 0)) log({ msg: "ci_experience_projection", ...report });
      }, { logEveryMs: EXPERIENCE_BRAKE_LOG_EVERY_MS });
    }
  });
  const retention = createExperienceLoop({
    intervalMs: EXPERIENCE_RETENTION_INTERVAL_MS,
    onError: (err) => log({ msg: "ci_experience_retention_failed", error: redactForLog(err, 200) }),
    run: async () => {
      const result = await purgeExpiredExperiences({ pool, tenantId, windows, ports });
      if (result.experiences + result.missed + result.deltas + result.marks > 0) log({ msg: "ci_experience_retention", ...result });
    }
  });

  let unregister: (() => void) | undefined;
  const stopLoops = async (): Promise<void> => {
    await Promise.all([projector.stop(), retention.stop()]);
  };
  return {
    api: {
      list: (tenant, filter) => listExperiences(pool, tenant, filter),
      get: (tenant, experienceId) => getExperience(pool, tenant, experienceId),
      stats: (tenant) => experienceStats(pool, tenant),
      forget: (tenant, experienceId, actorPersonId) => forgetExperience({ pool, tenantId: tenant, ports }, experienceId, actorPersonId),
      // Rettelsen committes først; deretter leser prosjektoren hendelsen (ikke vent på svaret, og under nødbremsen hopper runden over som alle andre).
      correct: async (tenant, experienceId, actor) => {
        const result = await correctExperience({ pool, tenantId: tenant, ports, append: correctionAppender(tenant, actor) }, experienceId, actor);
        if (result.status === "corrected") void projector.kick();
        return result;
      }
    },
    projector,
    retention,
    start() {
      log({ msg: "ci_experience_ledger", enabled: true, windows });
      projector.start();
      retention.start();
      unregister = registerSignalDrain(
        { name: "experience_ledger", drain: stopLoops, deadlineMs: EXPERIENCE_DRAIN_DEADLINE_MS },
        deps.proc !== undefined ? { proc: deps.proc } : {}
      );
    },
    async stop() {
      unregister?.();
      unregister = undefined;
      await stopLoops();
    }
  };
}
