import type { LogFinding } from "./log-scanner.ts";
import type { FakeWorld } from "./world/fake-world.ts";

export interface CleanState {
  readonly world: Pick<FakeWorld, "unexpectedEgress">;
  /** Henter inn egress-hendelser fra prosessenes loggfiler (preloadens synkrone logg) før kontrollen. */
  readonly collect: () => void;
  /** Hemmelighetsmønstre + kjente test-hemmeligheter i prosessloggene. */
  readonly scan: () => Promise<readonly LogFinding[]>;
}

/**
 * Flytens sluttkontroll (L4): ingen utgående trafikk utenfor FakeWorld (blokkert og logget av preloaden, eller en forespørsel ingen fake kjente)
 * og ingen hemmeligheter i prosessloggene. Kaster med detaljer; en flyt som ikke kaller denne (via `system.assertClean()`) feiler vakten.
 */
export async function assertCleanState(state: CleanState): Promise<void> {
  state.collect();
  const egress = state.world.unexpectedEgress();
  if (egress.length > 0) throw new Error(`uventet utgående trafikk (${egress.length}):\n${egress.map((e) => `- ${e.kind}: ${e.detail}`).join("\n")}`);
  const findings = await state.scan();
  if (findings.length > 0) throw new Error(`hemmeligheter i prosesslogger:\n${findings.map((f) => `- ${f.source} ${f.rule} x${f.count}`).join("\n")}`);
}
