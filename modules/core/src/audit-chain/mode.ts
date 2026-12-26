/**
 * WP-MC13b (HF3 MC-13 TA1-TA3): bryteren for revisjonskjedens JOBBER. Selve kjeden bygges ALLTID av databasen (migrasjon 180), uavhengig av denne.
 *
 *  off (standard; tom/usatt)  ingen jobb, ingen sjekk, ingen filer: worker er uendret.
 *  observe                    worker lager sjekkpunkter og verifiserer (periodisk + daglig full verifisering) og varsler gjennom vakthunden.
 *  enforce                    som observe, og i tillegg kreves en skrivbar sjekkpunktsink ved oppstart (fail closed); sinkfeil og utdatert verifisering er kritiske.
 *
 * Ingen modus blokkerer handlinger: å stanse klasse D ved brutt kjede er en egen eierbeslutning (DEFERRED).
 * Verdiene gjengis aldri i feilmeldinger.
 */
export const AUDIT_CHAIN_ENV = "JARVIS_MC_AUDIT_CHAIN";
export const AUDIT_CHECKPOINT_DIR_ENV = "JARVIS_MC_AUDIT_CHECKPOINT_DIR";

export type AuditChainMode = "off" | "observe" | "enforce";

export interface AuditChainConfig {
  readonly mode: AuditChainMode;
  /** Mappen den enkle filsinken skriver til; `null` = ingen sink. Ubrukt når modus er `off`. */
  readonly checkpointDir: string | null;
}

export class AuditChainConfigError extends Error {
  /** `detail` er kun en feilkode (f.eks. `EACCES`), aldri en verdi eller en sti. */
  constructor(readonly code: "audit_chain_flag_invalid" | "audit_chain_dir_invalid" | "audit_chain_dir_required" | "audit_chain_dir_unwritable", detail?: string) {
    super(detail === undefined ? code : `${code}:${detail}`);
    this.name = "AuditChainConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** Modusen uten å kaste: en ukjent verdi gir `off` her (vernevisningen merker den `invalid` og stopper oppstarten, se `apps/api/src/guard-modes.ts`). */
export function auditChainMode(env: Env): AuditChainMode {
  const raw = env[AUDIT_CHAIN_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

/** Hele konfigurasjonen. Ukjent modus kaster; mappen kontrolleres kun når modus ikke er `off` (en feil mappe skal ikke stoppe en prosess som ikke bruker den). */
export function auditChainConfigFromEnv(env: Env): AuditChainConfig {
  const raw = env[AUDIT_CHAIN_ENV];
  if (raw !== undefined && raw !== "" && raw !== "off" && raw !== "observe" && raw !== "enforce") throw new AuditChainConfigError("audit_chain_flag_invalid");
  const mode = auditChainMode(env);
  if (mode === "off") return { mode, checkpointDir: null };
  const dir = env[AUDIT_CHECKPOINT_DIR_ENV];
  if (dir === undefined || dir === "") {
    if (mode === "enforce") throw new AuditChainConfigError("audit_chain_dir_required");
    return { mode, checkpointDir: null };
  }
  if (!dir.startsWith("/") || dir.includes("\0")) throw new AuditChainConfigError("audit_chain_dir_invalid");
  return { mode, checkpointDir: dir };
}
