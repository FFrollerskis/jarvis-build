import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  CONNECTION_ACTOR_RE, CONNECTION_CORRELATION_RE, PROVIDER_EVIDENCE_REF_RE, PROVIDER_GATED_FUNCTIONS, PROVIDER_SLUG_RE, PROVIDER_VERIFICATION_ID_RE, PROVIDER_VERIFICATION_KINDS, providerVerificationBlocks, providerVerificationEventTypeFor,
  providerVerificationReasonAllowed, type ProviderBlockDecision, type ProviderGatedFunction, type ProviderVerificationKind, type ProviderVerificationReasonCode, type ProviderVerificationRow, type ProviderVerificationStatus
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "../services/audit-writer.ts";
import { containsSecret } from "../services/secret-scan.ts";
import { newProviderVerificationId } from "./id.ts";
import { PROVIDER_VERIFICATION_COLUMNS, parseProviderRowsForEvaluation, toProviderVerificationRow } from "./store.ts";

/**
 * WP-MC6a (K6; AI5/D-MC-18, HF3 §13.3): provider-verifiseringen som tjeneste. `provider_verifications` STARTER ved organisasjonens opprettelse (idempotent seeding-funksjon, `seedForOrganization`: MC2-livssyklusen kan kalle den; den er IKKE koblet inn i MC2-kode her),
 * kan kjøres PÅ NYTT ved endring av provider/region/datakasse/vilkår (`rerun`), og sperrer KUN det raden oppgir i `blocks` (evaluatoren `providerVerificationBlocks`, ren, i contracts). Kjøres med ADMIN-pool (migrate-tjenesten/CLI): runtime-rollen har kun SELECT, og databasevaktene
 * gjelder uansett. Hver operasjon er EN transaksjon med statusendringen, hendelsesraden (utsatt databasevakt krever den) og revisjonsraden. Ingen leverandørkall, ingen verdi: `evidence_ref` er en ugjennomsiktig referanse (et dokument-/sak-id), aldri innholdet.
 *
 * Eier-suverenitet (D-41): eieren kan alltid `waive` en verifisering (med en evidensreferanse til sin egen beslutning); en `waived` eller `passed` verifisering sperrer ikke. Det finnes ingen kunstig godkjenningssperre for eier; sperren gjelder kun REGISTRERTE
 * `ai_provider`-/delegerte tilkoblinger med persondata (S2/S3), og tilbakeføres av eieren selv.
 */
export type ProviderVerificationErrorCode =
  | "input_invalid" | "value_like" | "actor_invalid" | "correlation_invalid" | "reason_invalid" | "tenant_not_found" | "verification_not_found" | "transition_illegal" | "evidence_required" | "expiry_invalid" | "conflict";

export class ProviderVerificationError extends Error {
  constructor(readonly code: ProviderVerificationErrorCode, readonly problems: readonly string[] = []) {
    super(`provider_verification:${code}${problems.length > 0 ? `:${problems.join(",")}` : ""}`);
    this.name = "ProviderVerificationError";
  }
}

/** Standardsperren for en seedet rad: begge funksjonene (en verifisering kan snevres av eieren ved en bevisst ny seeding med andre `blocks`, ikke ved en stille endring). */
export const DEFAULT_PROVIDER_BLOCKS: readonly ProviderGatedFunction[] = PROVIDER_GATED_FUNCTIONS;

const LONG_RUN = /[A-Za-z0-9]{32,}/;
const valueLike = (text: string): boolean => containsSecret(text) || LONG_RUN.test(text);
const auditPersonOf = (actor: string): string => (actor.startsWith("person:") ? actor.slice("person:".length) : "system");
const TEN_YEARS_MS = 10 * 366 * 86_400_000;

export interface SeedProviderInput {
  readonly tenant_id: string;
  readonly provider: string;
  readonly actor: string;
  readonly correlation?: string | undefined;
  readonly blocks?: readonly ProviderGatedFunction[] | undefined;
}

/**
 * Seeder (idempotent) de to radene (juridisk og teknisk) for (tenant, provider) på en EKSISTERENDE tenant-transaksjonsklient: rader som finnes røres ikke (ingen ny hendelse); nye rader får `not_started`, en `seeded`-hendelse og en revisjonsrad. Returnerer antall NYE rader.
 * Brukes av `ProviderVerificationService.seed` og av `ConnectionRegistry.register` (en ai_provider-/delegert tilkobling med persondata seeder radene for sin provider).
 */
export async function seedProviderOnClient(client: pg.PoolClient, input: SeedProviderInput): Promise<number> {
  const blocks = [...(input.blocks ?? DEFAULT_PROVIDER_BLOCKS)];
  let created = 0;
  for (const kind of PROVIDER_VERIFICATION_KINDS) {
    const id = newProviderVerificationId();
    const res = await client.query(
      `INSERT INTO provider_verifications (verification_id, tenant_id, provider, kind, blocks, created_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, provider, kind) DO NOTHING RETURNING verification_id`,
      [id, input.tenant_id, input.provider, kind, blocks, input.actor]
    );
    if ((res.rowCount ?? 0) === 0) continue;
    created += 1;
    await client.query(
      `INSERT INTO provider_verification_events (event_id, tenant_id, verification_id, event_type, from_status, to_status, reason_code, actor, correlation) VALUES ($1, $2, $3, 'seeded', NULL, 'not_started', 'seeded', $4, $5)`,
      [`pev-${randomUUID()}`, input.tenant_id, id, input.actor, input.correlation ?? null]
    );
    await writeAudit(client, { tenant_id: input.tenant_id, person_id: auditPersonOf(input.actor) }, {
      type: "provider_verification.seeded", decision: "ALLOW", payload: { verification_id: id, provider: input.provider, kind, blocks }
    });
  }
  return created;
}

/** Meldingen om en verifiseringsrad som ikke lot seg tolke i en liste (kun id når den selv er en gyldig id; aldri en verdi). */
export interface ProviderVerificationInvalidReport {
  readonly verification_id: string | null;
}

export interface ProviderVerificationServiceOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Kalles for hver rad `list` hoppet over fordi den ikke lot seg tolke (en feil i mottakeren svelges: en teller kan aldri velte en lesing). */
  readonly onInvalid?: (report: ProviderVerificationInvalidReport) => void;
}

export type ProviderVerificationChange = { readonly row: ProviderVerificationRow; readonly changed: boolean };

export class ProviderVerificationService {
  private readonly now: () => Date;
  private readonly onInvalid: ((report: ProviderVerificationInvalidReport) => void) | undefined;

  constructor(private readonly pool: pg.Pool, options: ProviderVerificationServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.onInvalid = options.onInvalid;
  }

  /**
   * Starter provider-verifiseringen for en organisasjon: seeder juridisk og teknisk rad for hver oppgitte provider (idempotent). Kalles av org-opprettelsen (MC2-livssyklusen kan kalle den; ikke koblet inn her) og av `register` for nye providere.
   * Returnerer antall NYE rader. Ingen provider = ingenting.
   */
  async seedForOrganization(tenantId: string, providers: readonly string[], actor: string, correlation?: string): Promise<{ readonly seeded: number }> {
    this.checkActor(actor, correlation);
    for (const provider of providers) if (!PROVIDER_SLUG_RE.test(provider)) throw new ProviderVerificationError("input_invalid", ["provider_invalid"]);
    if (new Set(providers).size !== providers.length) throw new ProviderVerificationError("input_invalid", ["provider_duplicate"]);
    try {
      return await withTenantTransaction(this.pool, tenantId, async (client) => {
        let seeded = 0;
        for (const provider of providers) seeded += await seedProviderOnClient(client, { tenant_id: tenantId, provider, actor, ...(correlation !== undefined ? { correlation } : {}) });
        return { seeded };
      });
    } catch (err) {
      throw this.mapDbError(err);
    }
  }

  /** `not_started -> pending`: verifiseringen er i gang (evidens kan oppgis allerede nå). */
  async start(tenantId: string, verificationId: string, actor: string, evidenceRef: string | null, correlation?: string): Promise<ProviderVerificationChange> {
    return this.change(tenantId, verificationId, { to: "pending", reason: evidenceRef === null ? "started" : "evidence_registered", actor, correlation, evidenceRef });
  }

  /** `pending -> passed`: godkjent, med en ugjennomsiktig evidensreferanse (påkrevd) og en valgfri frist (`expiresAt`, i fremtiden, høyst ti år frem). Utløpt = blokkerer igjen. */
  async pass(tenantId: string, verificationId: string, actor: string, evidenceRef: string, expiresAt: Date | null, correlation?: string): Promise<ProviderVerificationChange> {
    return this.change(tenantId, verificationId, { to: "passed", reason: "evidence_registered", actor, correlation, evidenceRef, expiresAt });
  }

  /** `pending|passed -> failed`. */
  async fail(tenantId: string, verificationId: string, actor: string, evidenceRef: string | null, correlation?: string): Promise<ProviderVerificationChange> {
    return this.change(tenantId, verificationId, { to: "failed", reason: "verification_failed", actor, correlation, evidenceRef });
  }

  /** Eierens uttrykkelige fritak (D-41: ingen kunstig sperre for en suveren eier): `waived` krever en evidensreferanse til selve beslutningen og kan ha en frist. En `waived` verifisering sperrer ikke. */
  async waive(tenantId: string, verificationId: string, actor: string, evidenceRef: string, expiresAt: Date | null, correlation?: string): Promise<ProviderVerificationChange> {
    return this.change(tenantId, verificationId, { to: "waived", reason: "waived_by_owner", actor, correlation, evidenceRef, expiresAt });
  }

  /** Utløp (`passed|waived -> expired`): kalles av sveipet når fristen er passert. */
  async expire(tenantId: string, verificationId: string, actor: string, correlation?: string): Promise<ProviderVerificationChange> {
    return this.change(tenantId, verificationId, { to: "expired", reason: "expired", actor, correlation, evidenceRef: undefined });
  }

  /**
   * Re-kjøring ved endring (`passed|failed|expired|waived -> pending`; D-MC-18): provider, region, datakasse eller vilkår er endret (eller eieren velger det). Evidensen og fristen fra den forrige godkjenningen nullstilles (den gjelder ikke lenger), og funksjonene
   * verifiseringen sperrer er sperret igjen til den er godkjent på nytt. Gjelder begge radene for provideren (juridisk og teknisk) når `kind` utelates. Allerede `pending`/`not_started` er en no-op.
   */
  async rerun(tenantId: string, provider: string, reason: ProviderVerificationReasonCode, actor: string, kind?: ProviderVerificationKind, correlation?: string): Promise<{ readonly matched: number; readonly changed: number }> {
    if (!PROVIDER_SLUG_RE.test(provider)) throw new ProviderVerificationError("input_invalid", ["provider_invalid"]);
    if (!providerVerificationReasonAllowed("rerun", reason)) throw new ProviderVerificationError("reason_invalid");
    this.checkActor(actor, correlation);
    const rows = (await this.list(tenantId, { provider })).filter((r) => kind === undefined || r.kind === kind);
    let changed = 0;
    for (const row of rows) {
      if (row.status === "pending" || row.status === "not_started") continue;
      const res = await this.change(tenantId, row.verification_id, { to: "pending", reason, actor, correlation, evidenceRef: undefined });
      if (res.changed) changed += 1;
    }
    return { matched: rows.length, changed };
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- lesing

  async list(tenantId: string, filter: { provider?: string } = {}): Promise<ProviderVerificationRow[]> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 ORDER BY provider, kind`, [tenantId]);
      const rows: ProviderVerificationRow[] = [];
      for (const raw of res.rows as Record<string, unknown>[]) {
        try {
          const row = toProviderVerificationRow(raw);
          if (filter.provider === undefined || row.provider === filter.provider) rows.push(row);
        } catch {
          // en rad som ikke lar seg tolke hoppes over (den velter aldri hele listen) og meldes; evaluatoren behandler den som en SPERRENDE syntetisk rad (`rowsForEvaluation`)
          this.reportInvalid(raw);
        }
      }
      return rows;
    });
  }

  async get(tenantId: string, verificationId: string): Promise<ProviderVerificationRow | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 AND verification_id = $2`, [tenantId, verificationId]);
      const raw = res.rows[0] as Record<string, unknown> | undefined;
      return raw === undefined ? null : toProviderVerificationRow(raw);
    });
  }

  async events(tenantId: string, verificationId: string): Promise<Array<{ event_type: string; from_status: string | null; to_status: string; reason_code: string; actor: string; correlation: string | null; occurred_at: string }>> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(
        "SELECT event_type, from_status, to_status, reason_code, actor, correlation, occurred_at FROM provider_verification_events WHERE tenant_id = $1 AND verification_id = $2 ORDER BY occurred_at, event_id", [tenantId, verificationId]
      );
      return (res.rows as Array<Record<string, unknown>>).map((r) => ({
        event_type: String(r["event_type"]), from_status: r["from_status"] === null ? null : String(r["from_status"]), to_status: String(r["to_status"]), reason_code: String(r["reason_code"]), actor: String(r["actor"]),
        correlation: r["correlation"] === null ? null : String(r["correlation"]), occurred_at: new Date(r["occurred_at"] as string).toISOString()
      }));
    });
  }

  /**
   * Evaluatoren over tenantens rader (oppslag + den rene `providerVerificationBlocks`). En rad som ikke lar seg tolke er en SPERRENDE syntetisk rad (fail closed; samme regel som gatewayens leser): en annen godkjent rad for provideren slipper aldri funksjonen
   * gjennom på bekostning av en rad som ikke kan leses.
   */
  async blocks(tenantId: string, provider: string, fn: ProviderGatedFunction, now: Date = this.now()): Promise<ProviderBlockDecision> {
    const { rows } = await this.rowsForEvaluation(tenantId, provider);
    return providerVerificationBlocks(rows, { tenant_id: tenantId, provider, fn, now });
  }

  /**
   * Radene en EVALUERING ser for provideren (samme som gatewayens leser): en rad som ikke lar seg tolke er erstattet av en sperrende syntetisk rad, og `unreadable` teller dem. Brukes av `blocks` og av eier-CLI-ens forhåndsvisning av hva gatewayen avgjør.
   */
  async rowsForEvaluation(tenantId: string, provider: string): Promise<{ readonly rows: ProviderVerificationRow[]; readonly unreadable: number }> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const res = await client.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 AND provider = $2 ORDER BY kind`, [tenantId, provider]);
      return parseProviderRowsForEvaluation(tenantId, res.rows as Record<string, unknown>[], [provider]);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- internt

  private reportInvalid(raw: Record<string, unknown>): void {
    if (this.onInvalid === undefined) return;
    const id = raw["verification_id"];
    try {
      this.onInvalid({ verification_id: typeof id === "string" && PROVIDER_VERIFICATION_ID_RE.test(id) ? id : null });
    } catch {
      // en teller/logg kan aldri velte en lesing
    }
  }

  private checkActor(actor: string, correlation: string | undefined): void {
    if (typeof actor !== "string" || !CONNECTION_ACTOR_RE.test(actor) || valueLike(actor)) throw new ProviderVerificationError("actor_invalid");
    if (correlation !== undefined && (typeof correlation !== "string" || !CONNECTION_CORRELATION_RE.test(correlation) || valueLike(correlation))) throw new ProviderVerificationError("correlation_invalid");
  }

  private async change(
    tenantId: string, verificationId: string,
    op: { to: ProviderVerificationStatus; reason: ProviderVerificationReasonCode; actor: string; correlation: string | undefined; evidenceRef: string | null | undefined; expiresAt?: Date | null }
  ): Promise<ProviderVerificationChange> {
    this.checkActor(op.actor, op.correlation);
    if (typeof verificationId !== "string" || verificationId === "") throw new ProviderVerificationError("verification_not_found");
    if (op.evidenceRef !== undefined && op.evidenceRef !== null && (!PROVIDER_EVIDENCE_REF_RE.test(op.evidenceRef) || valueLike(op.evidenceRef))) throw new ProviderVerificationError("input_invalid", ["evidence_ref_invalid"]);
    if ((op.to === "passed" || op.to === "waived") && (op.evidenceRef === undefined || op.evidenceRef === null)) throw new ProviderVerificationError("evidence_required");
    const nowMs = this.now().getTime();
    if (op.expiresAt !== undefined && op.expiresAt !== null) {
      const ms = op.expiresAt instanceof Date ? op.expiresAt.getTime() : Number.NaN;
      if (!Number.isFinite(ms) || ms <= nowMs || ms > nowMs + TEN_YEARS_MS) throw new ProviderVerificationError("expiry_invalid");
    }
    try {
      return await withTenantTransaction(this.pool, tenantId, async (client) => {
        const cur = await client.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 AND verification_id = $2 FOR UPDATE`, [tenantId, verificationId]);
        const found = cur.rows[0] as Record<string, unknown> | undefined;
        if (found === undefined) throw new ProviderVerificationError("verification_not_found");
        const row = toProviderVerificationRow(found);
        if (row.status === op.to) return { row, changed: false };
        const type = providerVerificationEventTypeFor(row.status, op.to);
        if (type === null) throw new ProviderVerificationError("transition_illegal", [`${row.status}>${op.to}`]);
        if (!providerVerificationReasonAllowed(type, op.reason)) throw new ProviderVerificationError("reason_invalid");
        const sets: string[] = ["status = $3"];
        const params: unknown[] = [tenantId, verificationId, op.to];
        if (op.to === "passed" || op.to === "waived") {
          params.push(op.evidenceRef);
          sets.push(`evidence_ref = $${params.length}`);
          params.push(op.expiresAt === undefined || op.expiresAt === null ? null : op.expiresAt.toISOString());
          sets.push(`expires_at = $${params.length}`);
        } else if (op.to === "failed" || (op.to === "pending" && op.evidenceRef !== undefined)) {
          params.push(op.evidenceRef ?? null);
          sets.push(`evidence_ref = $${params.length}`);
        }
        await client.query(`UPDATE provider_verifications SET ${sets.join(", ")} WHERE tenant_id = $1 AND verification_id = $2`, params);
        await client.query(
          `INSERT INTO provider_verification_events (event_id, tenant_id, verification_id, event_type, from_status, to_status, reason_code, actor, correlation) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [`pev-${randomUUID()}`, tenantId, verificationId, type, row.status, op.to, op.reason, op.actor, op.correlation ?? null]
        );
        await writeAudit(client, { tenant_id: tenantId, person_id: auditPersonOf(op.actor) }, {
          type: "provider_verification.changed", decision: "ALLOW", reason: op.reason,
          payload: { verification_id: verificationId, provider: row.provider, kind: row.kind, from_status: row.status, to_status: op.to, event_type: type, actor: op.actor }
        });
        const after = await client.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 AND verification_id = $2`, [tenantId, verificationId]);
        return { row: toProviderVerificationRow(after.rows[0] as Record<string, unknown>), changed: true };
      });
    } catch (err) {
      throw err instanceof ProviderVerificationError ? err : this.mapDbError(err);
    }
  }

  private mapDbError(err: unknown): ProviderVerificationError {
    const e = err as { code?: unknown; message?: unknown; constraint?: unknown };
    const message = typeof e.message === "string" ? e.message : "";
    if (e.code === "23505") {
      // M1: kun (tenant, provider, art)-unikheten er en reell konflikt; ethvert annet unikhetsbrudd (f.eks. `audit_events_pkey` etter en restore) bobler opp med KUN kode og navn på begrensningen (aldri en verdi).
      if (e.constraint === "provider_verifications_tenant_id_provider_kind_key") return new ProviderVerificationError("conflict");
      throw new Error(`provider_verification_db_error:23505:${typeof e.constraint === "string" && /^[a-z0-9_]{1,63}$/.test(e.constraint) ? e.constraint : "unknown"}`);
    }
    if (e.code === "23503") return new ProviderVerificationError("tenant_not_found");
    if (e.code === "23514" && /expiry_invalid/.test(message)) return new ProviderVerificationError("expiry_invalid");
    if (e.code === "23514" && /transition_illegal/.test(message)) return new ProviderVerificationError("transition_illegal");
    if (e.code === "23514") return new ProviderVerificationError("input_invalid", ["db_check"]);
    // Alt annet (tilkobling, tidsavbrudd, rettigheter) bobler opp uendret: aldri en stille «ok».
    throw err;
  }
}
