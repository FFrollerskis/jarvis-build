/**
 * WP-MC6b: AI-EGRESS-PORTEN. Leser fakta, lar den rene evaluatoren avgjøre, og reviderer et nei (eller «ville nektet» i `observe`). Porten kaster aldri og kan bare gjøre et kall strengere:
 *  - `enforce`: `block: true` når avgjørelsen er nei. Kan fakta ikke leses (feil, tidsavbrudd), er et kall til en EKSTERN leverandør nektet (`egress_unavailable`, fail closed). Et kall til en lokal leverandør forlater ikke maskinen og slipper da gjennom.
 *  - `observe`: aldri `block`; nektingen revideres og logges som «ville nektet».
 * Logg og revisjon bærer kun koder og id-er, aldri innhold.
 */
import { aiDataClassFor, evaluateAiEgress, type AiEgressActiveMode, type AiEgressCheck, type AiEgressDecision, type AiEgressFacts, type AiEgressPort, type AiEgressService, type AiEgressSubject, type AiEgressSurface, type AiEgressVerdict } from "@jarvis/contracts";
import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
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

/** Revisjon via den ENE skriveren (`writeAudit`), i en egen kort tenant-transaksjon. */
export class PgAiEgressAuditSink implements AiEgressAuditSink {
  constructor(private readonly pool: pg.Pool) {}

  async record(subject: AiEgressSubject, record: AiEgressAuditRecord): Promise<void> {
    await withTenantTransaction(this.pool, subject.tenant_id, (client) =>
      writeAudit(client, { tenant_id: subject.tenant_id, person_id: subject.person_id ?? "system", ...(subject.session_id !== undefined ? { session_id: subject.session_id } : {}), ...(subject.device_id !== undefined ? { device_id: subject.device_id } : {}) }, {
        type: record.type,
        decision: record.type === "ai_egress.denied" ? "deny" : "would_deny",
        reason: record.reason,
        tool_id: "ai_egress",
        action: record.surface,
        payload: { ...record.payload },
        ...(subject.task_id !== undefined ? { task_id: subject.task_id } : {}),
        ...(subject.trace_id !== undefined ? { trace_id: subject.trace_id } : {})
      })
    );
  }
}

export interface AiEgressGateOptions {
  readonly mode: AiEgressActiveMode;
  readonly reader: AiEgressFactsReader;
  readonly audit: AiEgressAuditSink;
  /** Øvre tid for å lese fakta og for å skrive revisjonen. */
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  /** Kodelinjer uten innhold. */
  readonly log?: ((line: string) => void) | undefined;
}

export const AI_EGRESS_GATE_TIMEOUT_MS = 5_000;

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
  readonly #now: () => Date;
  readonly #log: (line: string) => void;

  constructor(options: AiEgressGateOptions) {
    this.mode = options.mode;
    this.#reader = options.reader;
    this.#audit = options.audit;
    this.#timeoutMs = options.timeoutMs ?? AI_EGRESS_GATE_TIMEOUT_MS;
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
      this.#log(`[jarvis] ${type} surface=${context.surface} provider=${check.provider_id} service=${check.service} class=${decision.data_class} reason=${decision.reason}`);
      try {
        await bounded(this.#audit.record(subject, {
          type, surface: context.surface, reason: decision.reason,
          payload: { provider_id: check.provider_id, service: check.service, data_class: decision.data_class, locality: check.locality, ...(context.purpose !== undefined ? { purpose: context.purpose } : {}) }
        }), this.#timeoutMs);
      } catch {
        // Revisjonen er ikke en del av avgjørelsen: et nei står selv om revisjonen ikke lar seg skrive.
        this.#log(`[jarvis] ai_egress_audit_failed surface=${context.surface} provider=${check.provider_id}`);
      }
    }
    return this.verdict(decision);
  }

  toJSON(): { mode: AiEgressActiveMode } {
    return { mode: this.mode };
  }
}
