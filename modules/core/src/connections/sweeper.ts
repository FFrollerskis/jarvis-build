import type pg from "pg";
import {
  CONNECTION_LIVE_STATUSES, effectiveVerificationStatus, planConnectionSweep, rotationStatus, type ConnectionRow, type ConnectionSignalSink, type ConnectionSweepAction, type DelegatedFacts, type ProviderVerificationRow
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { listAllTenantIds } from "../services/tenant-catalog.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { ConnectionRegistry, ConnectionRegistryError } from "./registry.ts";
import { ProviderVerificationService } from "./providers.ts";
import { connectionColumns, connectionIdOfRaw, parseConnectionRow, reportInvalidConnection, type ConnectionInvalidSink } from "./store.ts";

/**
 * WP-MC6a (K3 `tick`, A5): den periodiske gjennomgangen. KUN STRAMMER inn, aldri løsner (en gjenopptakelse er alltid en eier-handling): en delegert tilkobling hvis person ikke lenger har et brukbart medlemskap, eller hvis organisasjonen er `suspended`/`offboarding`/ikke aktiv,
 * blir `suspended`/`revoked` med hendelse; en verifisering som er utløpt får `verification_expired`; en tilkobling med rotasjon som er forfalt, et tilbakekalt secret_ref eller en mislykket/utløpt verifisering speiles som `degraded` (en MÅLING, aldri en sperre: D-41), og
 * går tilbake til `active` når grunnen er borte. Provider-verifiseringer som er utløpt får `expired` (utløpt = blokkerer igjen). Sveipet er IDEMPOTENT (den rene planen `planConnectionSweep` over den ferske tilstanden; en tilkobling som allerede er i målstatusen røres ikke) og AVGRENSET
 * (maks `limit` tilkoblinger per tenant per kjøring). Hver endring er sin egen transaksjon via registeret (en feil på én rad stopper aldri de andre). Kjøres med ADMIN-pool (CLI `sweep`): runtime-rollen har ingen skriverett til registeret, og HÅNDHEVELSEN (gatewayen leser ved hvert kall) er
 * umiddelbar uavhengig av sveipet; sveipet gir status, hendelser, revisjon og invalidering via hendelseskøen.
 */
export interface ConnectionSweeperOptions {
  readonly now?: () => Date;
  /** Det TOTALE taket: maks tilkoblinger per tenant per kjøring (standard 5000, lest i omganger over en nøkkelmarkør; `truncated` KUN når taket nås). */
  readonly limit?: number;
  /** Omgangsstørrelsen for en lesing (standard 200): én spørring per omgang, markøren er siste `connection_id`. */
  readonly batchSize?: number;
  /** Aktøren i hendelser og revisjon (standard `system:connection_sweep`). */
  readonly actor?: string;
  readonly signals?: ConnectionSignalSink;
  readonly onInvalid?: ConnectionInvalidSink;
}

/**
 * Fiks-runde 1 (A-L3): sveipet leser nå i omganger over en nøkkelmarkør (`connection_id > siste`) innenfor ÉN kjøring, og taket er det TOTALE antallet rader per tenant (før: de første 200 etter id, hver gang, og rad 201+ ble aldri gjennomgått).
 * Standardtaket er hevet til 5000 (CLI `--limit` 1-9999 er uendret); `truncated` betyr nå at taket ble nådd mens flere rader fantes.
 */
export const DEFAULT_SWEEP_LIMIT = 5_000;
export const DEFAULT_SWEEP_BATCH_SIZE = 200;

export interface SweepOutcome {
  readonly tenant_id: string;
  readonly scanned: number;
  readonly suspended: number;
  readonly revoked: number;
  readonly degraded: number;
  readonly recovered: number;
  readonly verification_expired: number;
  readonly provider_verifications_expired: number;
  /** Tilkoblinger planen ville endret, men som allerede var i målstatusen eller ikke lenger kunne endres (idempotens). */
  readonly skipped: number;
  /** Uventede feil på én rad (løkka fortsatte): kjør sveipet på nytt. */
  readonly failed: number;
  /** Rader som ikke lot seg tolke og IKKE er nådd. */
  readonly unreadable: number;
  /** `true` når taket (`limit`) ble nådd: det kan finnes flere rader enn de som ble gjennomgått. */
  readonly truncated: boolean;
}

interface SweepRow {
  readonly row: ConnectionRow;
  readonly delegated: DelegatedFacts | null;
  readonly secret_ref_status: string | null;
  readonly rotation_status: string | null;
}

export class ConnectionSweeper {
  private readonly now: () => Date;
  private readonly limit: number;
  private readonly batchSize: number;
  private readonly actor: string;

  constructor(private readonly pool: pg.Pool, private readonly registry: ConnectionRegistry, private readonly providers: ProviderVerificationService, private readonly options: ConnectionSweeperOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.limit = options.limit ?? DEFAULT_SWEEP_LIMIT;
    this.batchSize = Number.isSafeInteger(options.batchSize) && (options.batchSize as number) >= 1 ? (options.batchSize as number) : DEFAULT_SWEEP_BATCH_SIZE;
    this.actor = options.actor ?? "system:connection_sweep";
  }

  async sweepTenant(tenantId: string, correlation?: string): Promise<SweepOutcome> {
    const now = this.now();
    let unreadable = 0;
    const { rows, truncated } = await this.readRows(tenantId, now, () => {
      unreadable += 1;
    });
    let suspended = 0;
    let revoked = 0;
    let degraded = 0;
    let recovered = 0;
    let expired = 0;
    let skipped = 0;
    let failed = 0;
    for (const item of rows) {
      const actions = planConnectionSweep({ row: item.row, delegated: item.delegated, secret_ref_status: item.secret_ref_status, rotation_status: item.rotation_status, now });
      for (const action of actions) {
        try {
          const changed = await this.apply(tenantId, item.row.connection_id, action, correlation);
          if (!changed) skipped += 1;
          else if (action.op === "suspend") suspended += 1;
          else if (action.op === "revoke") revoked += 1;
          else if (action.op === "degrade") degraded += 1;
          else if (action.op === "recover") recovered += 1;
          else expired += 1;
        } catch (err) {
          if (err instanceof ConnectionRegistryError && (err.code === "transition_illegal" || err.code === "connection_not_found")) skipped += 1;
          else failed += 1;
        }
      }
    }
    const providerExpired = await this.expireProviderVerifications(tenantId, now, correlation);
    failed += providerExpired.failed;
    const outcome: SweepOutcome = {
      tenant_id: tenantId, scanned: rows.length, suspended, revoked, degraded, recovered, verification_expired: expired, provider_verifications_expired: providerExpired.expired, skipped, failed, unreadable, truncated
    };
    await this.summarize(outcome);
    return outcome;
  }

  /**
   * Alle tenanter (bundet av katalogens tak): hver tenant for seg; en feil på én stopper aldri de andre. `truncated` = katalogen ga akkurat taket (det kan finnes flere tenanter enn de som ble gjennomgått; kjør på nytt med et høyere tak).
   */
  async sweepAll(tenantLimit = 200, correlation?: string): Promise<{ readonly tenants: number; readonly outcomes: readonly SweepOutcome[]; readonly failed_tenants: number; readonly truncated: boolean }> {
    const tenantIds = await listAllTenantIds(this.pool, tenantLimit, { quiet: true });
    const outcomes: SweepOutcome[] = [];
    let failedTenants = 0;
    for (const tenantId of tenantIds) {
      try {
        outcomes.push(await this.sweepTenant(tenantId, correlation));
      } catch {
        failedTenants += 1;
      }
    }
    return { tenants: tenantIds.length, outcomes, failed_tenants: failedTenants, truncated: tenantIds.length >= tenantLimit };
  }

  private async apply(tenantId: string, connectionId: string, action: ConnectionSweepAction, correlation: string | undefined): Promise<boolean> {
    switch (action.op) {
      case "suspend": return (await this.registry.suspend(tenantId, connectionId, action.reason, this.actor, correlation)).changed;
      case "revoke": return (await this.registry.revoke(tenantId, connectionId, action.reason, this.actor, correlation)).changed;
      case "expire_verification": return (await this.registry.markVerificationExpired(tenantId, connectionId, this.actor, correlation)).changed;
      case "degrade": return (await this.registry.markDegraded(tenantId, connectionId, action.reason, this.actor, correlation)).changed;
      case "recover": return (await this.registry.markRecovered(tenantId, connectionId, this.actor, correlation)).changed;
    }
  }

  /**
   * Levende tilkoblinger med fakta (medlem, organisasjon, secret_ref + rotasjon). Lest i OMGANGER (`batchSize`, standard 200) over en nøkkelmarkør (`connection_id > siste lest`) innenfor ÉN kjøring, til taket (`limit`, totalt per tenant) er nådd eller radene tar slutt.
   * `truncated` er `true` KUN når taket ble nådd mens flere rader fantes (ikke bare fordi en omgang var full). En rad som ikke lar seg tolke hoppes over og telles; den teller mot taket og flytter markøren som alle andre.
   * En ekstra rad leses som «finnes flere?»-probe og forbrukes aldri. Antall omganger er begrenset (taket / omgangsstørrelsen + 1), så en markør som ikke flytter seg aldri kan gi en uendelig løkke.
   */
  private async readRows(tenantId: string, now: Date, onUnreadable: () => void): Promise<{ rows: SweepRow[]; truncated: boolean }> {
    const rows: SweepRow[] = [];
    const maxBatches = Math.ceil(Math.max(this.limit, 0) / this.batchSize) + 1;
    let consumed = 0;
    let cursor: string | null = null;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const want = Math.max(0, Math.min(this.batchSize, this.limit - consumed));
      const raws = await this.readBatch(tenantId, cursor, want + 1);
      const more = raws.length > want;
      for (const raw of raws.slice(0, want)) {
        consumed += 1;
        try {
          const row = parseConnectionRow(raw, this.options.onInvalid);
          const memberStatus = raw["member_status"];
          const delegated: DelegatedFacts | null = row.mode !== "delegated_user" ? null : {
            member_usable: memberStatus === "active" && raw["member_started"] === true && raw["member_not_expired"] === true,
            member_status: typeof memberStatus === "string" ? memberStatus : null,
            org_lifecycle_state: typeof raw["org_lifecycle_state"] === "string" ? (raw["org_lifecycle_state"] as string) : null
          };
          rows.push({ row, delegated, secret_ref_status: typeof raw["secret_ref_status"] === "string" ? (raw["secret_ref_status"] as string) : null, rotation_status: rotationOf(raw, now) });
        } catch {
          onUnreadable();
          reportInvalidConnection(this.options.onInvalid, { connection_id: connectionIdOfRaw(raw), kind: "row_invalid", columns: [] });
        }
      }
      if (!more) return { rows, truncated: false };
      if (consumed >= this.limit) return { rows, truncated: true };
      const last = raws[want - 1]?.["connection_id"];
      if (typeof last !== "string" || last.length === 0) break; // en markør som ikke kan flyttes: stopp (aldri en uendelig løkke) og si fra
      cursor = last;
    }
    return { rows, truncated: true };
  }

  /** Én omgang: maks `fetch` levende rader etter markøren, i `connection_id`-rekkefølge (egen kortlevd tenant-transaksjon). */
  private async readBatch(tenantId: string, cursor: string | null, fetch: number): Promise<Record<string, unknown>[]> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT ${connectionColumns("c")},
                pt.status AS member_status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS member_started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS member_not_expired,
                o.lifecycle_state AS org_lifecycle_state,
                s.status AS secret_ref_status, s.risk_class AS secret_ref_risk_class, s.rotation_max_age_days AS secret_ref_max_age, s.last_rotated_at AS secret_ref_last_rotated_at
           FROM service_connections c
           LEFT JOIN person_tenants pt ON pt.person_id = c.delegated_person_id AND pt.tenant_id = c.tenant_id
           LEFT JOIN organizations o ON o.tenant_id = c.tenant_id
           LEFT JOIN secret_refs s ON s.tenant_id = c.tenant_id AND s.secret_ref_id = c.secret_ref_id
          WHERE c.tenant_id = $1 AND c.status = ANY($2::text[]) AND ($4::text IS NULL OR c.connection_id > $4::text)
          ORDER BY c.connection_id LIMIT $3`,
        [tenantId, [...CONNECTION_LIVE_STATUSES], fetch, cursor]
      );
      return res.rows as Record<string, unknown>[];
    });
  }

  private async expireProviderVerifications(tenantId: string, now: Date, correlation: string | undefined): Promise<{ expired: number; failed: number }> {
    let expired = 0;
    let failed = 0;
    let rows: ProviderVerificationRow[] = [];
    try {
      rows = await this.providers.list(tenantId);
    } catch {
      return { expired, failed: 1 };
    }
    for (const row of rows) {
      if (row.status !== "passed" && row.status !== "waived") continue;
      if (effectiveVerificationStatus(row, now) !== "expired") continue;
      try {
        if ((await this.providers.expire(tenantId, row.verification_id, this.actor, correlation)).changed) expired += 1;
      } catch {
        failed += 1;
      }
    }
    return { expired, failed };
  }

  /** ÉN oppsummering per tenant og kjøring (revisjon + signal) når noe ble endret eller noe feilet; en tom kjøring er stille. */
  private async summarize(outcome: SweepOutcome): Promise<void> {
    const changes = outcome.suspended + outcome.revoked + outcome.degraded + outcome.recovered + outcome.verification_expired + outcome.provider_verifications_expired;
    if (changes === 0 && outcome.failed === 0 && outcome.unreadable === 0) return;
    try {
      await withTenantTransaction(this.pool, outcome.tenant_id, (client) =>
        writeAudit(client, { tenant_id: outcome.tenant_id, person_id: "system" }, {
          type: "connection.swept", decision: outcome.failed > 0 || outcome.unreadable > 0 ? "DENY" : "ALLOW", reason: outcome.failed > 0 ? "sweep_partial" : "swept",
          payload: {
            scanned: outcome.scanned, suspended: outcome.suspended, revoked: outcome.revoked, degraded: outcome.degraded, recovered: outcome.recovered, verification_expired: outcome.verification_expired,
            provider_verifications_expired: outcome.provider_verifications_expired, skipped: outcome.skipped, failed: outcome.failed, unreadable: outcome.unreadable, truncated: outcome.truncated
          }
        })
      );
    } catch {
      // revisjonen er best effort
    }
    try {
      await this.options.signals?.emit({ kind: "swept", tenant_id: outcome.tenant_id, at_ms: this.now().getTime(), code: outcome.failed > 0 ? "sweep_partial" : "swept" });
    } catch {
      // et signal kan aldri endre noe
    }
  }
}

/** Rotasjonsmålingen for det lenkede secret_ref-et (MC5b: samme rene funksjon). `null` = ikke lenket. En baseline som ikke lar seg tolke er `stale` (verste antakelse), aldri `ok`. */
function rotationOf(raw: Record<string, unknown>, now: Date): string | null {
  const status = raw["secret_ref_status"];
  if (typeof status !== "string") return null;
  let lastRotated: string | null = null;
  const v = raw["secret_ref_last_rotated_at"];
  if (v instanceof Date && Number.isFinite(v.getTime())) lastRotated = v.toISOString();
  else if (typeof v === "string" && Number.isFinite(Date.parse(v))) lastRotated = new Date(Date.parse(v)).toISOString();
  const maxAge = raw["secret_ref_max_age"];
  try {
    return rotationStatus({
      risk_class: raw["secret_ref_risk_class"], last_rotated_at: lastRotated, now, row_max_age_days: typeof maxAge === "number" ? maxAge : null
    }).status;
  } catch {
    return "stale";
  }
}
