import type pg from "pg";
import { AuditChainConfigError, AuditChainMonitor, FileCheckpointSink, auditChainConfigFromEnv, errorCode } from "@jarvis/core";
import type { HealthCheck } from "@jarvis/watchdog";

/**
 * WP-MC13b (HF3 MC-13 TA2): komposisjon av revisjonskjedens JOBBER i worker. Selve kjeden bygges alltid av databasen (migrasjon 180). Vakthunden drar syklusen: hvert tikk starter en forfallen runde i bakgrunnen
 * og svarer straks med sist kjente status, så ingen egen timer. `off` (standard) gir `null`: ingen objekter, ingen sjekk, ingen filer.
 */
export const AUDIT_CHAIN_CHECK = "audit_chain";
export const AUDIT_CHAIN_RUNBOOK = "docs/runbooks/WPMC13B_AUDIT_CHAIN.md";
/** Samme melding gjentas ikke oftere enn dette (vakthundens dedupe); en ny melding varsles straks. */
const COOLDOWN_MS = 6 * 60 * 60_000;

export interface AuditChainWiring {
  readonly monitor: AuditChainMonitor;
  readonly check: HealthCheck;
}

/**
 * Kaster `AuditChainConfigError` (kun koden) ved ukjent modus, ugyldig/manglende mappe, eller en mappe `enforce` ikke kan skrive til. `observe` med en ikke skrivbar mappe starter: sinkfeilen blir en advarsel i
 * statusen.
 */
export async function createAuditChainWiring(env: Readonly<Record<string, string | undefined>>, pool: pg.Pool): Promise<AuditChainWiring | null> {
  const config = auditChainConfigFromEnv(env);
  if (config.mode === "off") return null;
  const sink = config.checkpointDir === null ? undefined : new FileCheckpointSink(config.checkpointDir);
  if (config.mode === "enforce" && sink) {
    try {
      await sink.checkWritable();
    } catch (err) {
      throw new AuditChainConfigError("audit_chain_dir_unwritable", errorCode(err));
    }
  }
  const monitor = new AuditChainMonitor(pool, { mode: config.mode, ...(sink ? { sink } : {}) });
  const check: HealthCheck = { name: AUDIT_CHAIN_CHECK, runbook: AUDIT_CHAIN_RUNBOOK, cooldownMs: COOLDOWN_MS, run: async () => monitor.check() };
  return { monitor, check };
}
