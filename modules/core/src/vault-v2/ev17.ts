import type pg from "pg";
import { DEFAULT_ROTATION_POLICY, isCalendarRiskClass, rotationStatus, type SecretRefRow, type VaultEnvironment } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { SECRET_REF_COLUMNS, parseSecretRefRow, type SecretRefInvalidSink } from "./store.ts";

/**
 * WP-MC5b (K6, VT3): KILDEN for MÅLT alder til EV-17 (`modules/self-modification/src/evolution/credentials.ts`, porten `CredentialAgeSource`), implementert over registeret (`secret_refs`). Typene her er STRUKTURELT identiske med EV-17s (core kan ikke importere
 * self-modification; en test i apps/api bekrefter tilordnbarheten i begge retninger, samme mønster som MC5a sin `Ev17CredentialState`). Kun lesing, runtime-rollen (RLS FORCE: kun tenantens egne rader), kun refs/metadata - aldri en verdi eller en lokator.
 *
 * En tilkobling (EV-17 sin `ref` = connector-id) treffes av en LEVENDE rad (`active|rotation_required|rotating`) i prosessens miljø der `connector_id` er lik tilkoblingen ELLER `credential_ref` er en av tilkoblingens statiske refs. Flere rader bak samme tilkobling slås sammen
 * til DEN VERSTE (hendelsesstyrt rotasjonskrav > pågående rotasjon > stale > overdue > due_soon > ok > special; ved likhet den tidligste fristen, så id), slik at én gammel nøkkel aldri skjules av en fersk. En tilkobling uten levende rad får INGEN måling (EV-17 er da uendret for den).
 */
export interface Ev17AgeSubject {
  readonly ref: string;
  readonly connector_id: string;
  readonly credential_refs: readonly string[];
}

export interface Ev17MeasuredAge {
  readonly ref: string;
  readonly status: "ok" | "due_soon" | "overdue" | "stale" | "special";
  readonly phase: "none" | "rotation_required" | "rotating";
  readonly risk_class: "A" | "B" | "C" | "D" | "special";
  readonly age_days: number | null;
  readonly max_age_days: number | null;
  readonly deadline: string | null;
  readonly soon_hours: number;
  readonly rows: number;
}

/** Tak på antall levende rader som leses per måling: et eier-register er lite; overskridelsen er en FEIL (ukjent), aldri en stille avkorting. */
export const EV17_AGE_MAX_ROWS = 2000;
const DAY_MS = 86_400_000;
const LIVE_STATUSES: readonly SecretRefRow["status"][] = ["active", "rotation_required", "rotating"];

interface RowMeasure {
  readonly row: SecretRefRow;
  readonly out: Omit<Ev17MeasuredAge, "ref" | "rows">;
  readonly rank: number;
  readonly deadlineMs: number;
}

const STATUS_RANK: Readonly<Record<Ev17MeasuredAge["status"], number>> = Object.freeze({ stale: 50, overdue: 40, due_soon: 30, ok: 20, special: 10 });

function measureRow(row: SecretRefRow, now: Date): RowMeasure {
  const a = rotationStatus({ risk_class: row.risk_class, last_rotated_at: row.last_rotated_at, now, row_max_age_days: row.rotation_max_age_days });
  const phase: Ev17MeasuredAge["phase"] = row.status === "rotation_required" ? "rotation_required" : row.status === "rotating" ? "rotating" : "none";
  const soonDays = isCalendarRiskClass(row.risk_class) && a.max_age_days !== null ? Math.min(DEFAULT_ROTATION_POLICY.due_soon_days[row.risk_class], a.max_age_days) : 1;
  const rank = phase === "rotation_required" ? 100 : phase === "rotating" ? 90 : STATUS_RANK[a.status];
  return {
    row,
    rank,
    // En frist som mangler (baselinen kan ikke males) er «tidligst»: den skal vinne likhet.
    deadlineMs: a.deadline === null ? Number.NEGATIVE_INFINITY : Date.parse(a.deadline),
    out: {
      status: a.status, phase, risk_class: row.risk_class, age_days: a.age_ms === null ? null : Math.floor(a.age_ms / DAY_MS), max_age_days: a.max_age_days, deadline: a.deadline, soon_hours: Math.max(1, soonDays * 24)
    }
  };
}

/** Den verste av flere rader (stabil og deterministisk). */
function worse(a: RowMeasure, b: RowMeasure): RowMeasure {
  if (a.rank !== b.rank) return a.rank > b.rank ? a : b;
  if (a.deadlineMs !== b.deadlineMs) return a.deadlineMs < b.deadlineMs ? a : b;
  return a.row.secret_ref_id <= b.row.secret_ref_id ? a : b;
}

/** Ren sammenslåing: radene (kun levende, i riktig miljø) mot tilkoblingene. Utdata har kun tilkoblinger som HAR minst én levende rad. */
export function measureCredentialAges(rows: readonly SecretRefRow[], subjects: readonly Ev17AgeSubject[], now: Date): Map<string, Ev17MeasuredAge> {
  if (!Number.isFinite(now.getTime())) throw new RangeError("ev17_age_now_invalid");
  const live = rows.filter((r) => LIVE_STATUSES.includes(r.status));
  const out = new Map<string, Ev17MeasuredAge>();
  for (const subject of subjects) {
    let worst: RowMeasure | null = null;
    let count = 0;
    for (const row of live) {
      const hit = (row.connector_id !== null && row.connector_id === subject.connector_id) || (row.credential_ref !== null && subject.credential_refs.includes(row.credential_ref));
      if (!hit) continue;
      const m = measureRow(row, now);
      count += 1;
      worst = worst === null ? m : worse(worst, m);
    }
    if (worst !== null) out.set(subject.ref, { ref: subject.ref, ...worst.out, rows: count });
  }
  return out;
}

export interface PgCredentialAgeSourceOptions {
  /** Prosessens validerte miljø: kun rader i DETTE miljøet måles (en `staging`-ref er ikke i bruk av en `prod`-prosess). */
  readonly environment: VaultEnvironment;
  /** Teller/logg for en rad med en ugyldig tid (behandlet som ukjent = `stale`, aldri `ok`): kun faste koder og id-er. En rad som ellers ikke lar seg tolke feller malingen (aldri en stille tolkning). */
  readonly onInvalid?: SecretRefInvalidSink;
}

export class PgCredentialAgeSource {
  constructor(private readonly pool: pg.Pool, private readonly options: PgCredentialAgeSourceOptions) {}

  async measure(query: { readonly tenant_id: string; readonly subjects: readonly Ev17AgeSubject[]; readonly now: Date }): Promise<ReadonlyMap<string, Ev17MeasuredAge>> {
    if (query.subjects.length === 0) return new Map();
    const rows = await withTenantTransaction(this.pool, query.tenant_id, async (client) => {
      const res = await client.query(
        `SELECT ${SECRET_REF_COLUMNS} FROM secret_refs WHERE tenant_id = $1 AND environment = $2 AND status IN ('active', 'rotation_required', 'rotating') ORDER BY secret_ref_id LIMIT $3`,
        [query.tenant_id, this.options.environment, EV17_AGE_MAX_ROWS + 1]
      );
      return (res.rows as Record<string, unknown>[]).map((raw) => parseSecretRefRow(raw, this.options.onInvalid));
    });
    if (rows.length > EV17_AGE_MAX_ROWS) throw new Error("ev17_age_too_many_rows");
    return measureCredentialAges(rows, query.subjects, query.now);
  }
}
