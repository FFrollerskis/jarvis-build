import type pg from "pg";
import { connectionVerificationExpired, type ConnectionRow, type ConnectionEnvironment } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { CONNECTION_COLUMNS, connectionIdOfRaw, parseConnectionRow, reportInvalidConnection, type ConnectionInvalidSink } from "./store.ts";

/**
 * WP-MC6a (K7, CN5): KILDEN for tilkoblingsstatus til EV-17 (`modules/self-modification/src/evolution/credentials.ts`, porten `ConnectionStatusSource`), implementert over SAMME register (`service_connections`): ingen egen rotator, ingen rotasjonsutførelse. Typene her er
 * STRUKTURELT identiske med EV-17s (core kan ikke importere self-modification; en test i apps/api bekrefter tilordnbarheten i begge retninger, samme mønster som MC5b). Kun lesing, runtime-rollen (RLS FORCE: kun tenantens egne rader), kun id-er og faste koder - aldri en verdi.
 *
 * En tilkobling (EV-17 sin `ref` = connector-id) måles av de REGISTRERTE radene (ikke avviklet) i prosessens miljø for connectoren:
 *  - finnes det ingen rad som er i bruk (`pending`/`active`/`degraded`) og minst én er `revoked` (ingen er `suspended`: en bevisst suspendert tilkobling er eierens eget valg): `revoked_without_replacement`;
 *  - ellers den VERSTE av radene som er i bruk: verifisering utløpt (`expired`, eller `verified` med passert frist) > verifisering mislykket > `degraded`;
 *  - ellers INGEN måling (EV-17 er uendret for connectoren).
 */
export type Ev17ConnectionMeasure = "revoked_without_replacement" | "verification_expired" | "verification_failed" | "degraded";

export interface Ev17ConnectionSubject {
  readonly ref: string;
  readonly connector_id: string;
}

export interface Ev17MeasuredConnection {
  readonly ref: string;
  readonly measure: Ev17ConnectionMeasure;
  readonly connections: number;
}

/** Tak på antall rader som leses per måling: et eier-register er lite; overskridelsen er en FEIL (ukjent), aldri en stille avkorting. */
export const EV17_CONNECTION_MAX_ROWS = 2000;

/** Ren sammenslåing: radene (kun registrerte, i riktig miljø) mot tilkoblingene. Utdata har kun tilkoblinger med en måling. */
export function measureConnectionStatuses(rows: readonly ConnectionRow[], subjects: readonly Ev17ConnectionSubject[], now: Date): Map<string, Ev17MeasuredConnection> {
  if (!Number.isFinite(now.getTime())) throw new RangeError("ev17_connection_now_invalid");
  const out = new Map<string, Ev17MeasuredConnection>();
  for (const subject of subjects) {
    const mine = rows.filter((r) => r.connector_id === subject.connector_id && r.status !== "retired");
    if (mine.length === 0) continue;
    const inUse = mine.filter((r) => r.status === "pending" || r.status === "active" || r.status === "degraded");
    let measure: Ev17ConnectionMeasure | null = null;
    if (inUse.length === 0) {
      if (mine.some((r) => r.status === "revoked") && !mine.some((r) => r.status === "suspended")) measure = "revoked_without_replacement";
    } else if (inUse.some((r) => r.verification_status === "expired" || connectionVerificationExpired(r, now))) measure = "verification_expired";
    else if (inUse.some((r) => r.verification_status === "failed")) measure = "verification_failed";
    else if (inUse.some((r) => r.status === "degraded")) measure = "degraded";
    if (measure !== null) out.set(subject.ref, { ref: subject.ref, measure, connections: mine.length });
  }
  return out;
}

export interface PgConnectionStatusSourceOptions {
  /** Prosessens validerte miljø: kun rader i DETTE miljøet måles. */
  readonly environment: ConnectionEnvironment;
  /** Teller/logg for en rad med en ugyldig tid (tolerert) eller som ikke lar seg tolke (hoppes over): kun faste koder og id-er. */
  readonly onInvalid?: ConnectionInvalidSink;
}

export class PgConnectionStatusSource {
  constructor(private readonly pool: pg.Pool, private readonly options: PgConnectionStatusSourceOptions) {}

  async measure(query: { readonly tenant_id: string; readonly subjects: readonly Ev17ConnectionSubject[]; readonly now: Date }): Promise<ReadonlyMap<string, Ev17MeasuredConnection>> {
    if (query.subjects.length === 0) return new Map();
    const rows = await withTenantTransaction(this.pool, query.tenant_id, async (client) => {
      const res = await client.query(
        `SELECT ${CONNECTION_COLUMNS} FROM service_connections WHERE tenant_id = $1 AND environment = $2 AND connector_id = ANY($3::text[]) AND status <> 'retired' ORDER BY connection_id LIMIT $4`,
        [query.tenant_id, this.options.environment, query.subjects.map((s) => s.connector_id), EV17_CONNECTION_MAX_ROWS + 1]
      );
      const parsed: ConnectionRow[] = [];
      for (const raw of res.rows as Record<string, unknown>[]) {
        try {
          parsed.push(parseConnectionRow(raw, this.options.onInvalid));
        } catch {
          // En rad som ikke lar seg tolke blir en SYNLIG måling (aldri en stille «ok»): den hoppes over og meldes; connectoren får da kun målingen de lesbare radene gir.
          reportInvalidConnection(this.options.onInvalid, { connection_id: connectionIdOfRaw(raw), kind: "row_invalid", columns: [] });
        }
      }
      return parsed;
    });
    if (rows.length > EV17_CONNECTION_MAX_ROWS) throw new Error("ev17_connection_too_many_rows");
    return measureConnectionStatuses(rows, query.subjects, query.now);
  }
}
