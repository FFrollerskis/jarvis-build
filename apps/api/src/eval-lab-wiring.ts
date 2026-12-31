// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { EvalLabService, type EvalModelPort } from "@jarvis/eval-lab";
import type { PricingTable } from "@jarvis/model-gateway";
import type { ToolDefinition } from "@jarvis/tool-gateway";
import { EVAL_TOOL_ID, EvalLabTransport, evalLabToolDefinitions, type EvalOwner } from "./eval-lab.ts";

/**
 * WP-EV4: KOBLINGEN av eval-laboratoriet (HF2 EV-4) i api-prosessen, KUN med `JARVIS_EV_EVAL_RUNS=on` (eksakt). Flagget leses kun her.
 *
 * AV (usatt, tom streng eller `off`): ingen verktøy, ingen ruter, ingen databasebruk og ingen modellkall (identisk med main).
 * UKJENT verdi (`On`, `true`, `1`, en skrivefeil): api nekter å starte (kode 1), og meldingen bærer kun en fast kode, aldri verdien.
 * Ingenting kjøres av seg selv: det finnes ingen cron og ingen sveip; en kjøring starter bare når eieren ber om den. Se docs/runbooks/WPEV4_EVAL_LAB.md.
 */
export const EVAL_RUNS_FLAG = "JARVIS_EV_EVAL_RUNS";

export type EvalRunsProblem = "ev4_eval_flag_invalid";

type Env = Readonly<Record<string, string | undefined>>;

/** Ren kontroll av miljøet. AV gir aldri et problem; kun eksakt `on` er PÅ. */
export function evalRunsProblems(env: Env): EvalRunsProblem[] {
  const raw = env[EVAL_RUNS_FLAG];
  return raw === undefined || raw === "" || raw === "off" || raw === "on" ? [] : ["ev4_eval_flag_invalid"];
}

export interface EvalLabWiringDeps {
  readonly pool: pg.Pool;
  readonly models: EvalModelPort;
  readonly pricing: PricingTable;
  readonly owner: EvalOwner;
  /** Nødbremsen: `true` (eller en feil) stopper før neste modellkall. */
  readonly braked: () => Promise<boolean>;
  /** Frys av verktøyet (`owner_controls.freeze_connector` på `eval_lab`) stopper også en pågående kjøring. */
  readonly frozen: (toolId: string) => Promise<boolean>;
}

export interface EvalLabWiring {
  readonly on: boolean;
  readonly tools: ToolDefinition[];
}

/** Prosess-inngangen: en ugyldig verdi avslutter prosessen (kode 1) med en fast kode - ingen stille delvis oppstart. */
export function evalLabWiringOrExit(env: Env, deps: EvalLabWiringDeps): EvalLabWiring {
  const problems = evalRunsProblems(env);
  if (problems.length > 0) {
    console.error(JSON.stringify({ msg: "ev4_eval_config_invalid_refusing_to_start", problems, hint: "JARVIS_EV_EVAL_RUNS må være off eller on (on krever migrasjon 287, docs/runbooks/WPEV4_EVAL_LAB.md)" }));
    process.exit(1);
  }
  if (env[EVAL_RUNS_FLAG] !== "on") return { on: false, tools: [] };
  const service = new EvalLabService({
    pool: deps.pool,
    models: deps.models,
    pricing: deps.pricing,
    braked: async () => (await deps.braked()) || (await deps.frozen(EVAL_TOOL_ID))
  });
  return { on: true, tools: evalLabToolDefinitions(new EvalLabTransport(service, deps.owner)) };
}
