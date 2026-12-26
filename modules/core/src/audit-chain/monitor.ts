import { createHash } from "node:crypto";
import type pg from "pg";
import { errorCode, recordAuditViolation, runAuditChainCycle, type AuditCycleResult, type TenantViolations } from "./cycle.ts";
import type { AuditChainMode } from "./mode.ts";
import type { CheckpointSigner, CheckpointSink } from "./types.ts";

/**
 * WP-MC13b (TA2): tidsplanen rundt syklusene i worker. Ingen egne timere: hvert kall til `check()` (vakthundens tikk) starter en forfallen syklus i BAKGRUNNEN og svarer straks med sist kjente status. Sjekkpunkter og
 * verifisering av nye rader minst hver `checkpointIntervalMs` (standard 30 min), full verifisering minst hver `fullIntervalMs` (standard 24 t); `begin()` kjører den første fulle runden. Etter en runde med feil (full
 * eller kort) er neste forfalte runde FULL, og feilen står til en full runde har lyktes. Et funn står til en senere FULL runde har verifisert den tenanten rent (verken den korte runden eller en full runde som feilet
 * kan friskmelde en ødelagt kjede).
 */
export interface AuditChainStatus {
  readonly ok: boolean;
  readonly severity: "info" | "warning" | "critical";
  /** Teksten til eieren (tenant-id-er og koder, aldri innhold; en id som ikke har en trygg form vises som en hash). */
  readonly message: string;
  /** Teksten til hendelsen (kan leses av medlemmer): uten tenant-id-er. */
  readonly shared_message: string;
}

export interface AuditChainMonitorOptions {
  readonly mode: Exclude<AuditChainMode, "off">;
  readonly sink?: CheckpointSink;
  readonly signer?: CheckpointSigner;
  /** Sendes videre til runden (tak og sidestørrelse for tenantlisten). */
  readonly maxTenants?: number;
  readonly checkpointIntervalMs?: number;
  readonly fullIntervalMs?: number;
  readonly staleAfterMs?: number;
  readonly now?: () => number;
  /** Ekstra mottaker av funn (f.eks. en framtidig sikkerhetshendelses-produsent). Feil her påvirker aldri monitoren. */
  readonly onViolation?: (finding: TenantViolations) => Promise<void>;
  readonly log?: (entry: Record<string, unknown>) => void;
}

interface Completed {
  readonly startedAt: number;
  readonly completedAt: number;
  readonly result: AuditCycleResult;
}

const MINUTE = 60_000;
const MAX_REMEMBERED = 1000;

const SAFE_TENANT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** En tenant-id i en varseltekst: id-er med andre tegn (linjeskift, styretegn) vises som en kort hash. */
export function auditTenantLabel(tenantId: string): string {
  return SAFE_TENANT_LABEL.test(tenantId) ? tenantId : `ugyldig-id:${createHash("sha256").update(tenantId, "utf8").digest("hex").slice(0, 8)}`;
}

function fingerprint(finding: TenantViolations): string {
  return `${finding.tenant_id}|${finding.violations.map((v) => `${v.code}:${v.domain ?? ""}:${v.chain_seq ?? ""}:${v.audit_id ?? ""}`).join(",")}`;
}

export class AuditChainMonitor {
  private readonly checkpointIntervalMs: number;
  private readonly fullIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly now: () => number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private inFlight: Promise<void> | null = null;
  private lastFull: Completed | null = null;
  private lastShort: Completed | null = null;
  private lastStartedAt: number | null = null;
  private createdAt: number;
  private readonly recorded: string[] = [];
  /** Åpne funn pr. tenant. */
  private readonly open = new Map<string, TenantViolations>();

  constructor(private readonly pool: pg.Pool, private readonly options: AuditChainMonitorOptions) {
    this.checkpointIntervalMs = options.checkpointIntervalMs ?? 30 * MINUTE;
    this.fullIntervalMs = options.fullIntervalMs ?? 24 * 60 * MINUTE;
    this.staleAfterMs = options.staleAfterMs ?? 2 * 60 * MINUTE;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((entry) => console.error(JSON.stringify(entry)));
    this.createdAt = this.now();
  }

  /** Første fulle runde. Kaster aldri: feil havner i statusen. */
  begin(): Promise<void> {
    return this.inFlight ?? this.launch(true);
  }

  /** Venter på pågående runde (til tester og avslutning). */
  idle(): Promise<void> {
    return this.inFlight ?? Promise.resolve();
  }

  /** Kalles av vakthunden: start en forfallen runde i bakgrunnen og svar straks. */
  check(): AuditChainStatus {
    this.runDue();
    return this.status();
  }

  /** Starter en forfallen runde hvis ingen kjører. Gir løftet om runden (eller `null` når ingenting er forfalt). */
  runDue(): Promise<void> | null {
    if (this.inFlight) return this.inFlight;
    const at = this.now();
    const sinceStart = this.lastStartedAt === null ? Number.POSITIVE_INFINITY : at - this.lastStartedAt;
    // En runde med feil, også en kort (f.eks. sinken kunne ikke skrives), gjør neste forfalte runde FULL: en senere kort runde uten nye rader beviser ingenting, så bare en full runde kan friskmelde.
    const retry = (this.lastFull?.result.errors.length ?? 0) > 0 || (this.lastShort?.result.errors.length ?? 0) > 0;
    const fullDue = this.lastFull === null || at - this.lastFull.startedAt >= this.fullIntervalMs || (retry && sinceStart >= this.checkpointIntervalMs);
    if (fullDue && sinceStart >= Math.min(this.checkpointIntervalMs, this.fullIntervalMs)) return this.launch(true);
    if (sinceStart >= this.checkpointIntervalMs) return this.launch(false);
    return null;
  }

  private launch(full: boolean): Promise<void> {
    const startedAt = this.now();
    this.lastStartedAt = startedAt;
    const run = (async () => {
      try {
        const result = await runAuditChainCycle(this.pool, {
          full,
          ...(this.options.sink ? { sink: this.options.sink } : {}),
          ...(this.options.signer ? { signer: this.options.signer } : {}),
          ...(this.options.maxTenants === undefined ? {} : { maxTenants: this.options.maxTenants })
        });
        const completed: Completed = { startedAt, completedAt: this.now(), result };
        if (full) {
          this.lastFull = completed;
          this.lastShort = null;
          for (const tenantId of result.verified) this.open.delete(tenantId);
        } else this.lastShort = completed;
        for (const finding of result.findings) this.open.set(finding.tenant_id, finding);
        if (result.truncated) this.log({ msg: "audit_chain_tenant_list_truncated" });
        for (const warning of result.warnings) this.log({ msg: "audit_chain_warning", tenant_id: warning.tenant_id, code: warning.code });
        for (const error of result.errors) this.log({ msg: "audit_chain_cycle_error", tenant_id: error.tenant_id, code: error.code });
        for (const finding of result.findings) await this.report(finding);
      } catch (err) {
        this.log({ msg: "audit_chain_cycle_failed", code: errorCode(err) });
        const failed: AuditCycleResult = { full, tenants: 0, truncated: false, checked_rows: 0, checkpoints_created: 0, verified: [], findings: [], warnings: [], errors: [{ tenant_id: null, code: errorCode(err) }] };
        const completed: Completed = { startedAt, completedAt: this.now(), result: failed };
        if (full) this.lastFull = completed;
        else this.lastShort = completed;
      } finally {
        this.inFlight = null;
      }
    })();
    this.inFlight = run;
    return run;
  }

  private async report(finding: TenantViolations): Promise<void> {
    const key = fingerprint(finding);
    if (this.recorded.includes(key)) return;
    this.log({ msg: "audit_chain_violation", tenant_id: finding.tenant_id, count: finding.violation_count, codes: [...new Set(finding.violations.map((v) => v.code))] });
    try {
      await recordAuditViolation(this.pool, finding);
      this.recorded.push(key);
      if (this.recorded.length > MAX_REMEMBERED) this.recorded.shift();
    } catch (err) {
      this.log({ msg: "audit_chain_violation_record_failed", tenant_id: finding.tenant_id, code: errorCode(err) });
    }
    try {
      await this.options.onViolation?.(finding);
    } catch (err) {
      this.log({ msg: "audit_chain_violation_hook_failed", code: errorCode(err) });
    }
  }

  status(): AuditChainStatus {
    const findings = [...this.open.values()];
    if (findings.length > 0) {
      const tenants = findings.map((f) => auditTenantLabel(f.tenant_id));
      const codes = [...new Set(findings.flatMap((f) => f.violations.map((v) => v.code)))].sort();
      return {
        ok: false,
        severity: "critical",
        message: `revisjonskjeden har avvik (${codes.join(", ")}) i ${tenants.slice(0, 3).join(", ")}${tenants.length > 3 ? " m.fl." : ""}`,
        shared_message: "revisjonskjeden har avvik (se eiervarselet)"
      };
    }
    const strict: "critical" | "warning" = this.options.mode === "enforce" ? "critical" : "warning";
    const errors = [...(this.lastFull?.result.errors ?? []), ...(this.lastShort?.result.errors ?? [])];
    if (errors.length > 0) {
      const codes = [...new Set(errors.map((e) => e.code))].sort();
      return { ok: false, severity: strict, message: `revisjonsverifiseringen feilet (${codes.join(", ")})`, shared_message: "revisjonsverifiseringen feilet" };
    }
    const newest = Math.max(this.lastFull?.completedAt ?? 0, this.lastShort?.completedAt ?? 0);
    const reference = newest === 0 ? this.createdAt : newest;
    if (this.now() - reference >= this.staleAfterMs) {
      return { ok: false, severity: strict, message: "revisjonsverifiseringen er utdatert", shared_message: "revisjonsverifiseringen er utdatert" };
    }
    if (this.lastFull === null) return { ok: false, severity: "warning", message: "revisjonskjeden er ikke verifisert ennå", shared_message: "revisjonskjeden er ikke verifisert ennå" };
    if (this.lastFull.result.truncated || this.lastShort?.result.truncated === true) {
      return { ok: false, severity: strict, message: "revisjonsverifiseringen dekket ikke alle tenanter", shared_message: "revisjonsverifiseringen dekket ikke alle tenanter" };
    }
    // Sinkkvitteringen er en tilstand NÅ (kun nyeste runde teller); øvrige advarsler står til neste fulle runde.
    const latest = this.lastShort ?? this.lastFull;
    const warnings = [...new Set([
      ...[...this.lastFull.result.warnings, ...(this.lastShort?.result.warnings ?? [])].filter((w) => w.code !== "sink_unacknowledged"),
      ...latest.result.warnings.filter((w) => w.code === "sink_unacknowledged")
    ].map((w) => w.code))].sort();
    if (warnings.length > 0) return { ok: false, severity: strict, message: `revisjonsverifiseringen har advarsler (${warnings.join(", ")})`, shared_message: "revisjonsverifiseringen har advarsler" };
    return { ok: true, severity: "info", message: "revisjonskjeden er verifisert", shared_message: "revisjonskjeden er verifisert" };
  }
}
