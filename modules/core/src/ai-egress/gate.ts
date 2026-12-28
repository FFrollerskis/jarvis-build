/**
 * WP-MC6b: AI-EGRESS-PORTEN. Leser fakta, lar den rene evaluatoren avgjøre, og reviderer et nei (eller «ville nektet» i `observe`). Porten kaster aldri og kan bare gjøre et kall strengere:
 *  - `enforce`: `block: true` når avgjørelsen er nei. Kan fakta ikke leses (feil, tidsavbrudd), er et kall til en EKSTERN leverandør nektet (`egress_unavailable`, fail closed). Et kall til en lokal leverandør forlater ikke maskinen og slipper da gjennom.
 *  - `observe`: aldri `block`; nektingen revideres og logges som «ville nektet».
 * VENTETID er avgrenset: fakta høyst `AI_EGRESS_GATE_TIMEOUT_MS` og revisjonen høyst `AI_EGRESS_AUDIT_WAIT_MS` i `enforce` (samlet 2 s, under talegatewayens 3 s); i `observe` høyst `AI_EGRESS_OBSERVE_WAIT_MS` for hver, så porten aldri merkes. Et tidsavbrudd forkaster aldri skrivingen:
 * den fullfører i bakgrunnen. Serveren avbryter en hengende faktalesing (`PgAiEgressReader`) og en hengende revisjonsskriving (`AI_EGRESS_AUDIT_DB_TIMEOUT_MS`), så en tabellås holder ikke tilkoblinger; en avbrutt skriving logges (`ai_egress_audit_failed`).
 * Logg og revisjon bærer kun koder og id-er, aldri innhold.
 */
import { aiDataClassFor, evaluateAiEgress, type AiEgressActiveMode, type AiEgressCheck, type AiEgressDecision, type AiEgressFacts, type AiEgressPort, type AiEgressService, type AiEgressSubject, type AiEgressSurface, type AiEgressVerdict } from "@jarvis/contracts";
import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { orgFactsDbLimits, timeboxedPool } from "../org-runtime/timebox.ts";
import { writeAudit } from "../services/audit-writer.ts";

export interface AiEgressFactsReader {
  facts(query: { readonly tenant_id: string; readonly provider_id: string; readonly service: AiEgressService }): Promise<AiEgressFacts>;
}

export interface AiEgressAuditRecord {
  readonly type: "ai_egress.denied" | "ai_egress.would_deny";
  readonly surface: AiEgressSurface;
  readonly reason: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AiEgressAuditSink {
  record(subject: AiEgressSubject, record: AiEgressAuditRecord): Promise<void>;
}

/** Serverfristen for revisjonsskrivingen: `statement_timeout` = verdien, `lock_timeout` = halvparten (kjedelåsen tas innenfor `statement_timeout`; se `record`). Romslig mot vanlig kø i revisjonskjeden, men aldri evig. */
export const AI_EGRESS_AUDIT_DB_TIMEOUT_MS = 3_000;

/** Revisjon via den ENE skriveren (`writeAudit`), i en egen kort tenant-transaksjon med serverfrist. */
export class PgAiEgressAuditSink implements AiEgressAuditSink {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = timeboxedPool(pool, orgFactsDbLimits(AI_EGRESS_AUDIT_DB_TIMEOUT_MS));
  }

  async record(subject: AiEgressSubject, record: AiEgressAuditRecord): Promise<void> {
    await withTenantTransaction(this.pool, subject.tenant_id, async (client) => {
      await writeAudit(client, { tenant_id: subject.tenant_id, person_id: subject.person_id ?? "system", ...(subject.session_id !== undefined ? { session_id: subject.session_id } : {}), ...(subject.device_id !== undefined ? { device_id: subject.device_id } : {}) }, {
        type: record.type,
        decision: record.type === "ai_egress.denied" ? "deny" : "would_deny",
        reason: record.reason,
        tool_id: "ai_egress",
        action: record.surface,
        payload: { ...record.payload },
        ...(subject.task_id !== undefined ? { task_id: subject.task_id } : {}),
        ...(subject.trace_id !== undefined ? { trace_id: subject.trace_id } : {})
      });
      // Kjedetriggeren (migrasjon 180) er utsatt til COMMIT og tar kjedelåsen der, med egen `lock_timeout` (30 s). `statement_timeout` gjelder ikke i COMMIT, så den må kjøres her for at serverfristen skal dekke den.
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  }
}

export interface AiEgressGateOptions {
  readonly mode: AiEgressActiveMode;
  readonly reader: AiEgressFactsReader;
  readonly audit: AiEgressAuditSink;
  /** Øvre ventetid på fakta. Standard avhenger av modus. */
  readonly timeoutMs?: number | undefined;
  /** Øvre ventetid på revisjonsskrivingen (skrivingen fortsetter etterpå). Standard avhenger av modus. */
  readonly auditWaitMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  /** Kodelinjer uten innhold. */
  readonly log?: ((line: string) => void) | undefined;
}

export const AI_EGRESS_GATE_TIMEOUT_MS = 1_500;
export const AI_EGRESS_AUDIT_WAIT_MS = 500;
export const AI_EGRESS_OBSERVE_WAIT_MS = 250;

async function bounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("ai_egress_timeout")), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class AiEgressGate implements AiEgressPort {
  readonly mode: AiEgressActiveMode;
  readonly #reader: AiEgressFactsReader;
  readonly #audit: AiEgressAuditSink;
  readonly #timeoutMs: number;
  readonly #auditWaitMs: number;
  readonly #now: () => Date;
  readonly #log: (line: string) => void;

  constructor(options: AiEgressGateOptions) {
    this.mode = options.mode;
    this.#reader = options.reader;
    this.#audit = options.audit;
    this.#timeoutMs = options.timeoutMs ?? (options.mode === "observe" ? AI_EGRESS_OBSERVE_WAIT_MS : AI_EGRESS_GATE_TIMEOUT_MS);
    this.#auditWaitMs = options.auditWaitMs ?? (options.mode === "observe" ? AI_EGRESS_OBSERVE_WAIT_MS : AI_EGRESS_AUDIT_WAIT_MS);
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? ((line) => console.warn(line));
  }

  private async decide(check: AiEgressCheck): Promise<AiEgressDecision> {
    let facts: AiEgressFacts;
    try {
      facts = await bounded(this.#reader.facts({ tenant_id: check.tenant_id, provider_id: check.provider_id, service: check.service }), this.#timeoutMs);
    } catch {
      return check.locality === "local" ? { allowed: true, data_class: aiDataClassFor(check.sensitivity) } : { allowed: false, reason: "egress_unavailable", data_class: aiDataClassFor(check.sensitivity) };
    }
    try {
      return evaluateAiEgress(check, facts, this.#now());
    } catch {
      return { allowed: false, reason: "egress_unavailable", data_class: aiDataClassFor(check.sensitivity) };
    }
  }

  private verdict(decision: AiEgressDecision): AiEgressVerdict {
    return decision.allowed
      ? { block: false, allowed: true, data_class: decision.data_class }
      : { block: this.mode === "enforce", allowed: false, reason: decision.reason, data_class: decision.data_class };
  }

  async evaluate(check: AiEgressCheck): Promise<AiEgressVerdict> {
    return this.verdict(await this.decide(check));
  }

  async authorize(check: AiEgressCheck, subject: AiEgressSubject, context: { readonly surface: AiEgressSurface; readonly purpose?: string | undefined }): Promise<AiEgressVerdict> {
    const decision = await this.decide(check);
    if (!decision.allowed) {
      const type = this.mode === "enforce" ? "ai_egress.denied" as const : "ai_egress.would_deny" as const;
      // Strukturert JSON-linje som resten av driftsloggen: kun koder og id-er, aldri innhold. `msg` er revisjonstypen, så den kan søkes opp begge steder.
      this.#log(JSON.stringify({ msg: type, surface: context.surface, provider: check.provider_id, service: check.service, data_class: decision.data_class, reason: decision.reason }));
      const failed = (): void => this.#log(JSON.stringify({ msg: "ai_egress_audit_failed", surface: context.surface, provider: check.provider_id }));
      // (async-omslaget: en synkron feil i skriveren blir en avvist skriving, aldri et kast ut av porten)
      const written = (async () => this.#audit.record(subject, {
        type, surface: context.surface, reason: decision.reason,
        payload: { provider_id: check.provider_id, service: check.service, data_class: decision.data_class, locality: check.locality, ...(context.purpose !== undefined ? { purpose: context.purpose } : {}) }
      }))();
      // Revisjonen er ikke en del av avgjørelsen: et nei står selv om den ikke lar seg skrive. Ventingen er avgrenset; skrivingen fortsetter, og feiler den senere, logges det fortsatt.
      written.catch(failed);
      try {
        await bounded(written, this.#auditWaitMs);
      } catch {
        // tidsavbrudd (skrivingen går videre) eller feil (alt logget over)
      }
    }
    return this.verdict(decision);
  }

  toJSON(): { mode: AiEgressActiveMode } {
    return { mode: this.mode };
  }
}
