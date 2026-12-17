import { OUTCOME_REJECT_REASONS, type OutcomeRejectReason } from "@jarvis/contracts";

/**
 * WP-EV11: lukket feil for hele modulen. `reason` er ALLTID en av `OUTCOME_REJECT_REASONS`; databasens tekst, `detail`, tilkoblingsstreng og verdier gjengis ALDRI (de kan bære kallerens verdier eller infrastruktur).
 * `sqlstate` (de fem tegnene fra serveren) er kun til logging og diagnose, og når aldri et resultat som returneres til en kaller.
 */
export class OutcomeLedgerError extends Error {
  readonly reason: OutcomeRejectReason;
  readonly sqlstate: string | null;

  constructor(reason: OutcomeRejectReason, sqlstate: string | null = null) {
    super(reason);
    this.name = "OutcomeLedgerError";
    this.reason = reason;
    this.sqlstate = sqlstate !== null && SQLSTATE_FORMAT.test(sqlstate) ? sqlstate : null;
  }
}

const SQLSTATE_FORMAT = /^[0-9A-Z]{5}$/;

export function isOutcomeRejectReason(value: unknown): value is OutcomeRejectReason {
  return typeof value === "string" && (OUTCOME_REJECT_REASONS as readonly string[]).includes(value);
}

/** En databasefeil (en SQLSTATE fra serveren eller en Node-kode som `ECONNREFUSED`) bærer alltid en `code`-streng; en programmeringsfeil (`TypeError`, ...) gjør ikke det og skal komme høylytt frem, ikke maskeres. */
export function isDriverError(error: unknown): boolean {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string";
}

/**
 * Oversetter en databasefeil til en LUKKET årsak: trigger-kodene OL001-OL003, en kjent begrensning (unik, fremmednøkkel, CHECK, RLS, dataunntak) eller `ledger_unavailable` for alt annet.
 * Aldri databasens melding.
 */
export function mapDatabaseError(error: unknown): OutcomeLedgerError {
  if (error instanceof OutcomeLedgerError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const message = (error as { message?: unknown } | null)?.message;
  const sqlstate = typeof code === "string" ? code : null;
  switch (sqlstate) {
    case "OL002": return new OutcomeLedgerError("status_transition_invalid", sqlstate);
    case "OL003": return new OutcomeLedgerError("design_invalid", sqlstate);
    case "23505": return new OutcomeLedgerError("idempotency_conflict", sqlstate);
    case "23503": return new OutcomeLedgerError("parent_not_found", sqlstate);
    case "23514": return new OutcomeLedgerError("design_invalid", sqlstate);
    case "42501": return new OutcomeLedgerError(typeof message === "string" && /row-level security/.test(message) ? "scope_denied" : "ledger_unavailable", sqlstate);
    default:
      if (sqlstate !== null && sqlstate.startsWith("22")) return new OutcomeLedgerError("invalid_input", sqlstate);
      return new OutcomeLedgerError("ledger_unavailable", sqlstate);
  }
}
