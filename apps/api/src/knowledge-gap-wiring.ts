// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { redactForLog, registerSignalDrain, type SignalDrainProc } from "@jarvis/core";
import {
  dismissGap, listGaps, runKnowledgeGapDetection, sweepKnowledgeGaps, NOOP_EXPERT_ROUTER,
  type ExpertRouterPort, type KnowledgeGapPorts
} from "@jarvis/knowledge-gap";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import { taskFactsOf, toolFactsOf, type ToolLookup } from "./experience-ledger-wiring.ts";
import { underBrake, type BrakeReader } from "./kill-switch-brake.ts";
import type { KnowledgeGapApiDeps } from "./knowledge-gap-routes.ts";

/**
 * WP-JX7a (HF5 JX-7a): kobler kunnskapshullene (`@jarvis/knowledge-gap`) til API-prosessen. Her bygges PORTENE modulen trenger (verktøy- og jobbsensitivitet, områdegulvet og Expert Router-porten, no-op til HF4),
 * de to løkkene (deteksjon og opprydding) og eierens innsynsflate. Ingen modell, intet verktøy, intet varsel og ingen ekstern virkning; et hull gir aldri autoritet.
 *
 * AV som standard (`JARVIS_KNOWLEDGE_GAP`, KUN eksakt «on» slår på; alt annet er av). AV er identisk med main: ingen porter, ingen timer, ingen lytter, ingen rute, ingen loggline og ingen databasekall.
 */
export const KNOWLEDGE_GAP_FLAG = "JARVIS_KNOWLEDGE_GAP";
export const KNOWLEDGE_GAP_DETECT_INTERVAL_MS = 300_000;
export const KNOWLEDGE_GAP_SWEEP_INTERVAL_MS = 21_600_000;
export const KNOWLEDGE_GAP_DRAIN_DEADLINE_MS = 5_000;
/** Loggen om en hoppet deteksjonsrunde dempes til høyst hvert 15. minutt. */
export const KNOWLEDGE_GAP_BRAKE_LOG_EVERY_MS = 900_000;

export function parseKnowledgeGapFlag(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["JARVIS_KNOWLEDGE_GAP"] === "on";
}

/** Samme oversettelser som erfaringsregisteret bruker (finansnavnerom er alltid SECRET_RESTRICTED; en jobb uten bestemmbar sensitivitet er ukjent), så en sensitivitet aldri avhenger av hvilken leser som spør. */
export function createKnowledgeGapPorts(gateway: ToolLookup): KnowledgeGapPorts {
  return {
    toolSensitivity: (toolId, action) => {
      const definition = gateway.get(toolId, action);
      return definition === undefined ? undefined : toolFactsOf(definition).data_sensitivity;
    },
    taskSensitivity: (contract) => taskFactsOf(contract).data_sensitivity,
    spaceSensitivity: (space) => classifyContentSensitivity({ memory_spaces: [space] }).sensitivity
  };
}

export interface KnowledgeGapLoop {
  /** Kjører én runde nå; hopper over mens en forrige runde pågår (aldri to samtidig) eller etter `stop`. */
  tick(): Promise<void>;
  /** Starter timeren og kjører første runde med en gang. */
  start(): void;
  /** Stopper timeren og venter på en pågående runde. */
  stop(): Promise<void>;
}

function createKnowledgeGapLoop(opts: { intervalMs: number; run: () => Promise<void>; onError: (err: unknown) => void }): KnowledgeGapLoop {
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

export interface KnowledgeGaps {
  api: KnowledgeGapApiDeps;
  detector: KnowledgeGapLoop;
  sweeper: KnowledgeGapLoop;
  /** Starter begge løkkene (og registrerer nedstengingen). */
  start(): void;
  stop(): Promise<void>;
}

export interface KnowledgeGapWiringDeps {
  pool: pg.Pool;
  env: Readonly<Record<string, string | undefined>>;
  gateway: ToolLookup;
  killSwitch: BrakeReader;
  /** Eierens tenant og person: deteksjonen arbeider KUN der, og signaler uten egen person tilskrives eieren. */
  tenantId: string;
  ownerPersonId: string;
  /** Expert Router (HF4). Utelatt = no-op: ingenting sendes og ingenting markeres som sendt. */
  router?: ExpertRouterPort;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
  proc?: SignalDrainProc;
}

/** Oppstartskoblingen: bygger kunnskapshullene og STARTER løkkene. `undefined` med flagget av (da skjer ingenting). */
export function startKnowledgeGaps(deps: KnowledgeGapWiringDeps): KnowledgeGaps | undefined {
  const gaps = createKnowledgeGaps(deps);
  gaps?.start();
  return gaps;
}

/** Avslått: `undefined` uten å gjøre noe som helst. Ingenting kjører før `start()`. */
export function createKnowledgeGaps(deps: KnowledgeGapWiringDeps): KnowledgeGaps | undefined {
  if (!parseKnowledgeGapFlag(deps.env)) return undefined;
  const log = deps.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const now = deps.now ?? Date.now;
  const ports = createKnowledgeGapPorts(deps.gateway);
  const { pool, tenantId, ownerPersonId, killSwitch } = deps;
  const router = deps.router ?? NOOP_EXPERT_ROUTER;

  // Deteksjonen skriver (passivt) egne rader og kan sende et lukket ruteoppslag: den står under nødbremsen. Oppryddingen utløper og sletter kun, og kjører også med bremsen på.
  const detector = createKnowledgeGapLoop({
    intervalMs: KNOWLEDGE_GAP_DETECT_INTERVAL_MS,
    onError: (err) => log({ msg: "knowledge_gap_detection_failed", error: redactForLog(err, 200) }),
    run: async () => {
      await underBrake(killSwitch, "knowledge-gap-detect", async () => {
        const report = await runKnowledgeGapDetection({ pool, tenantId, ownerPersonId, now, ports, router, log: (line) => log(JSON.parse(line) as Record<string, unknown>) });
        const { facts, inserted, duplicates, recovered, routed, failed, invalid, truncated, router_errors } = report;
        if (inserted + recovered + routed + failed + invalid + truncated + router_errors > 0) log({ msg: "knowledge_gap_detection", facts, inserted, duplicates, recovered, routed, failed, invalid, truncated, router_errors });
      }, { logEveryMs: KNOWLEDGE_GAP_BRAKE_LOG_EVERY_MS });
    }
  });
  const sweeper = createKnowledgeGapLoop({
    intervalMs: KNOWLEDGE_GAP_SWEEP_INTERVAL_MS,
    onError: (err) => log({ msg: "knowledge_gap_sweep_failed", error: redactForLog(err, 200) }),
    run: async () => {
      const result = await sweepKnowledgeGaps({ pool, tenantId, now });
      if (result.expired + result.purged > 0) log({ msg: "knowledge_gap_sweep", ...result });
    }
  });

  let unregister: (() => void) | undefined;
  const stopLoops = async (): Promise<void> => {
    await Promise.all([detector.stop(), sweeper.stop()]);
  };
  return {
    api: {
      list: (tenant, filter) => listGaps(pool, tenant, filter),
      dismiss: (tenant, gapId, actor) => dismissGap(pool, tenant, gapId, actor, { now_ms: now() })
    },
    detector,
    sweeper,
    start() {
      log({ msg: "knowledge_gap", enabled: true });
      detector.start();
      sweeper.start();
      unregister = registerSignalDrain(
        { name: "knowledge_gap", drain: stopLoops, deadlineMs: KNOWLEDGE_GAP_DRAIN_DEADLINE_MS },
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
