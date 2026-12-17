import type pg from "pg";
import { z } from "zod";
import {
  OUTCOME_EXPERIMENT_STATUS_RANK,
  OUTCOME_ID_FORMAT,
  OUTCOME_SOURCE_TRUST,
  OUTCOME_WRITE_SOURCES,
  OutcomeActionInputSchema,
  OutcomeDecisionInputSchema,
  OutcomeExperimentInputSchema,
  OutcomeExperimentStatusUpdateSchema,
  OutcomeObservationInputSchema,
  isOutcomeLearnableSpace,
  type OutcomeActionInput,
  type OutcomeActionRecord,
  type OutcomeDecisionInput,
  type OutcomeDecisionRecord,
  type OutcomeExperimentInput,
  type OutcomeExperimentRecord,
  type OutcomeExperimentStatusUpdate,
  type OutcomeObservationInput,
  type OutcomeObservationRecord,
  type OutcomeRecorderPort,
  type OutcomeRejectReason,
  type OutcomeWriteContext,
  type OutcomeWriteResult,
  type OutcomeWriteSource
} from "@jarvis/contracts";
import { scanStructuredForSecrets, withTenantTransaction, writeAudit } from "@jarvis/core";
import { deriveCausalConfidence, experimentFactsOf, validateDesign, type ClaimExperimentFacts } from "./causality.ts";
import { isDriverError, mapDatabaseError, OutcomeLedgerError } from "./errors.ts";
import { canonicalJson, normalizeIso, sha256Hex } from "./json.ts";
import * as store from "./store.ts";
import type { LedgerScope } from "./store.ts";

/**
 * WP-EV11 punkt 3: SKRIVEPORTEN (`OutcomeRecorderPort`). Rekkefølgen er LÅST og er den samme for alle fem operasjoner:
 *   1. kontekst (tenant, rom, person, kilde, task, økt) har gyldig FORM (ellers `invalid_input`, uten revisjon: en uttrygg tenant/person skal aldri skrives noe sted);
 *   2. rommet er lærbart (`health`/`guest` gir `space_not_learnable`); 3. kilden og målekilden (`source_trust`) er TILLATT (`source_not_allowed`); 4. input har gyldig form (zod, strengt: ukjente felt og fritekst avvises);
 *   5. hemmelighetsskanning av ALT kallerbestemt (et funn AVVISER med `secret_detected`: aldri redigering av lagrede data); 6. idempotens (samme nøkkel + samme digest = gjentakelse som gir raden; samme nøkkel + annen digest = `idempotency_conflict`);
 *   7. forelder- og designsjekk; 8. innsetting og `audit_events` i SAMME transaksjon. Avslag revideres også (best effort, egen transaksjon, kun faste koder og id-er), og resultatet bærer ALLTID en lukket årsak, aldri databasetekst.
 * Produsenten kan ikke oppgi kausal tillit: den utledes her fra designet (`deriveCausalConfidence`).
 * KILDEN ER BUNDET TIL INSTANSEN (F-A5): `new OutcomeRecorder(pool, { source })`. Kallerens `ctx.source` må være nøyaktig den (ellers `source_not_allowed`), så en kaller kan ikke gi seg ut for en annen kilde; reglene under hviler på instansens kilde, ikke på kallerens påstand.
 * Bare instansen bundet til vekst-projektoren kan oppgi `registered_at`, føre et eksperiment som `closed` og skrive maskinavgjort tillit (`deterministic`/`rule`); alle andre kilder (eierens inngang) skriver `owner_confirmed`/`owner`.
 * ÆRLIG GRENSE: en kilde er en prosessintern tillitsgrense (koden i api-prosessen), ikke en autentisering; den som kan konstruere en instans bundet til projektorens kilde kan skrive som projektoren. Importgraf-vakten fester at bare koblingen konstruerer den.
 */

/** Kilden som kan oppgi `registered_at`, føre et eksperiment som `closed` og skrive maskinavgjort tillit. */
const PROJECTOR_SOURCE: OutcomeWriteSource = "growth_experiment_projector";

const Id = z.string().regex(OUTCOME_ID_FORMAT);
const ContextShape = z.object({ tenant_id: Id, memory_space_id: z.string().max(40), person_id: Id, source: z.string().max(80), task_id: Id, session_id: Id }).strict();

const REDACTED = "redacted";
const looksSecret = (value: string): boolean => scanStructuredForSecrets({ v: value }).findings.length > 0;
const auditSafe = (value: string): string => (looksSecret(value) ? REDACTED : value);

const idOf = (prefix: "oex" | "odc" | "oac" | "oob", scope: LedgerScope, key: string): string => `${prefix}_${sha256Hex(`${scope.tenant_id}|${scope.memory_space_id}|${prefix}|${key}`).slice(0, 32)}`;

interface Written<T> {
  readonly record: T;
  readonly replayed: boolean;
  readonly audit: { readonly action: string; readonly payload: Record<string, string | number | boolean | null> };
}

export interface OutcomeRecorderOptions {
  /** Skrivekilden instansen er bundet til (regel 4). Hver operasjon avvises med `source_not_allowed` når kallerens `ctx.source` er en annen. */
  readonly source: OutcomeWriteSource;
}

export class OutcomeRecorder implements OutcomeRecorderPort {
  private readonly source: OutcomeWriteSource;

  constructor(private readonly pool: pg.Pool, options: OutcomeRecorderOptions) {
    const source: unknown = (options as Partial<OutcomeRecorderOptions> | undefined)?.source;
    // En ubundet eller ukjent kilde er en programmeringsfeil som skal stoppe ved oppstart, aldri en skriver som godtar alt.
    if (typeof source !== "string" || !(OUTCOME_WRITE_SOURCES as readonly string[]).includes(source)) throw new RangeError("outcome_recorder_source_invalid");
    this.source = source as OutcomeWriteSource;
  }

  registerExperiment(ctx: OutcomeWriteContext, input: OutcomeExperimentInput): Promise<OutcomeWriteResult<OutcomeExperimentRecord>> {
    return this.execute("register_experiment", ctx, input, OutcomeExperimentInputSchema, async (client, scope, c, i): Promise<Written<OutcomeExperimentRecord>> => {
      // Kildens eget registreringstidspunkt kan bare gis av instansen bundet til vekst-projektoren (andre kilder er registrert når de lagres: DB-klokka).
      if (i.registered_at !== undefined && this.source !== PROJECTOR_SOURCE) throw new OutcomeLedgerError("invalid_input");
      // Et eksperiment kan bare FØRES som allerede lukket av kilden som projiserer et avsluttet eksperiment fra vekstregisteret; en annen kilde registrerer det som `registered` og går via statusmaskinen (OL002), så lukketidspunktet er alltid DB-klokka.
      if (i.status === "closed" && this.source !== PROJECTOR_SOURCE) throw new OutcomeLedgerError("source_not_allowed");
      const digest = sha256Hex(canonicalJson({ kind: "experiment", ...i, window_start: normalizeIso(i.window_start), window_end: normalizeIso(i.window_end), registered_at: i.registered_at === undefined ? null : normalizeIso(i.registered_at) }));
      const existing = await store.findExperimentByKey(client, scope, i.idempotency_key);
      if (existing !== null) return replayOrConflict(existing, digest, "register_experiment", "experiment");
      // Designvakten (utvalgsgulvet, armer, vindu, kontrollandel) er en ekte port på skrivestien, ikke bare en funksjon: uten kallet kunne et design under gulvet eller et holdout med flertallet i kontroll registreres.
      // Tiden er kun til tidsformsjekken i vakten (selve registreringstidspunktet settes av DB-klokka eller kildens eget); en gjentakelse over er allerede lagret og valideres ikke på nytt.
      const experimentId = idOf("oex", scope, i.idempotency_key);
      const design = validateDesign({
        experiment_id: experimentId,
        method: i.method,
        control_arm_key: i.control_arm_key,
        treatment_arm_keys: i.treatment_arm_keys,
        control_share_bp: i.control_share_bp,
        min_sample_per_arm: i.min_sample_per_arm,
        window_start: i.window_start,
        window_end: i.window_end,
        registered_at: i.registered_at ?? new Date().toISOString()
      });
      if (!design.ok) throw new OutcomeLedgerError("design_invalid");
      const record = await store.insertExperiment(client, {
        ...tagged(experimentId, scope, c, i.idempotency_key, digest),
        domain: i.domain, method: i.method, control_arm_key: i.control_arm_key, treatment_arm_keys: i.treatment_arm_keys, control_share_bp: i.control_share_bp, min_sample_per_arm: i.min_sample_per_arm,
        primary_metric_key: i.primary_metric_key, primary_metric_kind: i.primary_metric_kind, expected_direction: i.expected_direction, window_start: normalizeIso(i.window_start), window_end: normalizeIso(i.window_end),
        registered_at: i.registered_at === undefined ? null : normalizeIso(i.registered_at), status: i.status
      });
      return { record, replayed: false, audit: { action: "register_experiment", payload: { kind: "experiment", id: record.id, domain: record.domain, method: record.method, status: record.status } } };
    });
  }

  advanceExperimentStatus(ctx: OutcomeWriteContext, update: OutcomeExperimentStatusUpdate): Promise<OutcomeWriteResult<OutcomeExperimentRecord>> {
    return this.execute("advance_experiment_status", ctx, update, OutcomeExperimentStatusUpdateSchema, async (client, scope, _c, u): Promise<Written<OutcomeExperimentRecord>> => {
      const current = await store.findExperiment(client, scope, u.experiment_id, true);
      if (current === null) throw new OutcomeLedgerError("parent_not_found");
      if (current.status === u.status) return { record: current, replayed: true, audit: { action: "advance_experiment_status", payload: { kind: "experiment", id: current.id, status: current.status } } };
      if (OUTCOME_EXPERIMENT_STATUS_RANK[u.status] <= OUTCOME_EXPERIMENT_STATUS_RANK[current.status]) throw new OutcomeLedgerError("status_transition_invalid");
      const record = await store.updateExperimentStatus(client, scope, u.experiment_id, u.status);
      return { record, replayed: false, audit: { action: "advance_experiment_status", payload: { kind: "experiment", id: record.id, from_status: current.status, status: record.status } } };
    });
  }

  recordDecision(ctx: OutcomeWriteContext, input: OutcomeDecisionInput): Promise<OutcomeWriteResult<OutcomeDecisionRecord>> {
    return this.execute("record_decision", ctx, input, OutcomeDecisionInputSchema, async (client, scope, c, i): Promise<Written<OutcomeDecisionRecord>> => {
      const digest = sha256Hex(canonicalJson({ kind: "decision", ...i, decided_at: normalizeIso(i.decided_at) }));
      const existing = await store.findDecisionByKey(client, scope, i.idempotency_key);
      if (existing !== null) return replayOrConflict(existing, digest, "record_decision", "decision");
      if (i.experiment_id !== undefined) {
        const experiment = await store.findExperiment(client, scope, i.experiment_id);
        if (experiment === null) throw new OutcomeLedgerError("parent_not_found");
        if (i.arm !== experiment.control_arm_key && !experiment.treatment_arm_keys.includes(i.arm as string)) throw new OutcomeLedgerError("design_invalid");
        // Beslutningen forventer eksperimentets FORHÅNDSREGISTRERTE primærmetrikk (ikke en metrikk valgt etterpå); databasen binder ikke dette, så porten gjør det.
        if (i.expected_metric_key !== experiment.primary_metric_key) throw new OutcomeLedgerError("design_invalid");
      }
      const record = await store.insertDecision(client, {
        ...tagged(idOf("odc", scope, i.idempotency_key), scope, c, i.idempotency_key, digest),
        domain: i.domain, decision_kind: i.decision_kind, strategy_key: i.strategy_key, subject_kind: i.subject_kind, subject_id: i.subject_id, risk_class: i.risk_class, expected_metric_key: i.expected_metric_key,
        expected_direction: i.expected_direction, expected_window_days: i.expected_window_days, experiment_id: i.experiment_id ?? null, arm: i.arm ?? null, decided_at: normalizeIso(i.decided_at)
      });
      return { record, replayed: false, audit: { action: "record_decision", payload: { kind: "decision", id: record.id, domain: record.domain, decision_kind: record.decision_kind, strategy_key: record.strategy_key, risk_class: record.risk_class } } };
    });
  }

  recordAction(ctx: OutcomeWriteContext, input: OutcomeActionInput): Promise<OutcomeWriteResult<OutcomeActionRecord>> {
    return this.execute("record_action", ctx, input, OutcomeActionInputSchema, async (client, scope, c, i): Promise<Written<OutcomeActionRecord>> => {
      const digest = sha256Hex(canonicalJson({ kind: "action", ...i, acted_at: normalizeIso(i.acted_at) }));
      const existing = await store.findActionByKey(client, scope, i.idempotency_key);
      if (existing !== null) return replayOrConflict(existing, digest, "record_action", "action");
      if ((await store.findDecision(client, scope, i.decision_id)) === null) throw new OutcomeLedgerError("parent_not_found");
      const record = await store.insertAction(client, {
        ...tagged(idOf("oac", scope, i.idempotency_key), scope, c, i.idempotency_key, digest),
        decision_id: i.decision_id, action_ref_kind: i.action_ref.kind, action_ref_id: i.action_ref.id, status: i.status, acted_at: normalizeIso(i.acted_at)
      });
      return { record, replayed: false, audit: { action: "record_action", payload: { kind: "action", id: record.id, decision_id: record.decision_id, status: record.status } } };
    });
  }

  recordObservation(ctx: OutcomeWriteContext, input: OutcomeObservationInput): Promise<OutcomeWriteResult<OutcomeObservationRecord>> {
    return this.execute("record_observation", ctx, input, OutcomeObservationInputSchema, async (client, scope, c, i): Promise<Written<OutcomeObservationRecord>> => {
      // Maskinavgjort tillit (`deterministic`/`rule`) har bare vekst-projektoren; alle andre kilder (eierens inngang) skriver eierens egen tillit og verifikator. Kilden er instansens, aldri kallerens påstand.
      if (this.source !== PROJECTOR_SOURCE && (i.source_trust !== "owner_confirmed" || i.verifier_kind !== "owner")) throw new OutcomeLedgerError("source_not_allowed");
      const digest = sha256Hex(canonicalJson({ kind: "observation", ...i, window_start: normalizeIso(i.window_start), window_end: normalizeIso(i.window_end) }));
      const existing = await store.findObservationByKey(client, scope, i.idempotency_key);
      if (existing !== null) return replayOrConflict(existing, digest, "record_observation", "observation");
      const decision = await store.findDecision(client, scope, i.decision_id);
      if (decision === null) throw new OutcomeLedgerError("parent_not_found");
      // Observasjonen bærer beslutningens eget eksperiment og arm (databasen binder dem også).
      if (decision.experiment_id !== i.experiment_id || decision.arm !== i.arm_key) throw new OutcomeLedgerError("design_invalid");
      let facts: ClaimExperimentFacts | null = null;
      if (i.experiment_id !== undefined) {
        const experiment = await store.findExperiment(client, scope, i.experiment_id);
        if (experiment === null) throw new OutcomeLedgerError("parent_not_found");
        if (!experiment.treatment_arm_keys.includes(i.arm_key as string) || experiment.method !== i.method) throw new OutcomeLedgerError("design_invalid");
        // Observasjonen måler eksperimentets FORHÅNDSREGISTRERTE primærmetrikk (nøkkel og slag); en annen metrikk på samme eksperiment er en forskjellig, ikke forhåndsregistrert måling.
        if (i.metric_key !== experiment.primary_metric_key || i.metric_kind !== experiment.primary_metric_kind) throw new OutcomeLedgerError("design_invalid");
        facts = experimentFactsOf(experiment);
      }
      const confidence = deriveCausalConfidence({
        observation: { method: i.method, metric_key: i.metric_key, metric_kind: i.metric_kind, treatment: i.treatment, control: i.control, window_start: i.window_start, source_trust: i.source_trust, data_quality: i.data_quality, outcome_state: i.outcome_state, confounders: i.confounders },
        experiment: facts,
        superseded: false
      });
      const record = await store.insertObservation(client, {
        ...tagged(idOf("oob", scope, i.idempotency_key), scope, c, i.idempotency_key, digest),
        decision_id: i.decision_id, experiment_id: i.experiment_id ?? null, arm_key: i.arm_key ?? null, metric_key: i.metric_key, metric_kind: i.metric_kind, treatment: i.treatment, control: i.control ?? null,
        window_start: normalizeIso(i.window_start), window_end: normalizeIso(i.window_end), measurement_source_kind: i.measurement_source_kind, measurement_source_id: i.measurement_source_id, source_trust: i.source_trust,
        verifier_kind: i.verifier_kind, verifier_ref: i.verifier_ref ?? null, outcome_state: i.outcome_state, data_quality: i.data_quality, confounders: i.confounders, method: i.method, causal_confidence: confidence, supersedes: i.supersedes ?? null
      });
      return { record, replayed: false, audit: { action: "record_observation", payload: { kind: "observation", id: record.id, decision_id: record.decision_id, method: record.method, causal_confidence: record.causal_confidence, source_trust: record.source_trust } } };
    });
  }

  // ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // Felles løp
  // ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private async execute<TIn, TRec>(
    op: string,
    rawCtx: unknown,
    rawInput: unknown,
    schema: z.ZodType<TIn, z.ZodTypeDef, unknown>,
    run: (client: pg.PoolClient, scope: LedgerScope, ctx: OutcomeWriteContext, input: TIn) => Promise<Written<TRec>>
  ): Promise<OutcomeWriteResult<TRec>> {
    // 1. kontekstens form (uten revisjon når selv identiteten er uttrygg)
    const shape = ContextShape.safeParse(rawCtx);
    if (!shape.success) return { ok: false, reason: "invalid_input" };
    const loose = shape.data;
    const deny = async (reason: OutcomeRejectReason): Promise<OutcomeWriteResult<TRec>> => {
      await this.auditDenied(op, loose, reason);
      return { ok: false, reason };
    };
    // 2. rommet er lærbart
    if (!isOutcomeLearnableSpace(loose.memory_space_id)) return deny("space_not_learnable");
    // 3. kilden er den instansen er bundet til (ikke kallerens påstand), og målekilden er tillatt
    if (loose.source !== this.source) return deny("source_not_allowed");
    const trust = typeof rawInput === "object" && rawInput !== null ? (rawInput as { source_trust?: unknown }).source_trust : undefined;
    if (trust !== undefined && !(OUTCOME_SOURCE_TRUST as readonly unknown[]).includes(trust)) return deny("source_not_allowed");
    const ctx = loose as OutcomeWriteContext;
    // 4. input har gyldig form
    const parsed = schema.safeParse(rawInput);
    if (!parsed.success) return deny("invalid_input");
    // 5. hemmelighetsskanning av alt kallerbestemt
    if (scanStructuredForSecrets({ ctx, input: parsed.data }).findings.length > 0) return deny("secret_detected");

    const scope: LedgerScope = { tenant_id: ctx.tenant_id, memory_space_id: ctx.memory_space_id as LedgerScope["memory_space_id"] };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const written = await store.inScope(this.pool, scope, async (client) => {
          const w = await run(client, scope, ctx, parsed.data);
          if (!w.replayed) {
            await writeAudit(client, { tenant_id: ctx.tenant_id, person_id: ctx.person_id, session_id: ctx.session_id }, {
              type: "outcome_ledger.recorded",
              decision: "allowed",
              tool_id: "outcome_ledger",
              action: w.audit.action,
              capability_class: "A",
              task_id: ctx.task_id,
              payload: { ...w.audit.payload, memory_space_id: ctx.memory_space_id, source: ctx.source }
            });
          }
          return w;
        });
        return { ok: true, replayed: written.replayed, record: written.record };
      } catch (error) {
        const mapped = error instanceof OutcomeLedgerError ? error : isDriverError(error) ? mapDatabaseError(error) : null;
        if (mapped === null) throw error;
        // Et løp mellom to like skrivinger (unik nøkkel): les på nytt én gang, så en gjentakelse blir en gjentakelse og en annen digest en konflikt.
        if (attempt === 1 && mapped.reason === "idempotency_conflict" && mapped.sqlstate === "23505") continue;
        return deny(mapped.reason);
      }
    }
    return deny("ledger_unavailable");
  }

  /** Et avslag er også revisjonsverdig (best effort, egen transaksjon: en feil her maskerer aldri avslaget). Hvert felt kaller har bestemt skannes og erstattes med en fast kode ved funn. */
  private async auditDenied(op: string, ctx: z.infer<typeof ContextShape>, reason: OutcomeRejectReason): Promise<void> {
    if (looksSecret(ctx.tenant_id)) return;
    try {
      await withTenantTransaction(this.pool, ctx.tenant_id, (client) =>
        writeAudit(client, { tenant_id: ctx.tenant_id, person_id: auditSafe(ctx.person_id), session_id: auditSafe(ctx.session_id) }, {
          type: "outcome_ledger.write_denied",
          decision: "denied",
          reason,
          tool_id: "outcome_ledger",
          action: op,
          task_id: auditSafe(ctx.task_id),
          payload: { op, error_code: reason, memory_space_id: isOutcomeLearnableSpace(ctx.memory_space_id) ? ctx.memory_space_id : "not_learnable", source: (OUTCOME_WRITE_SOURCES as readonly string[]).includes(ctx.source) ? ctx.source : "not_allowed" }
        })
      );
    } catch (error) {
      console.error(JSON.stringify({ msg: "outcome_ledger_denial_audit_failed", error: error instanceof Error ? error.name : "non_error" }));
    }
  }
}

function tagged(id: string, scope: LedgerScope, ctx: OutcomeWriteContext, key: string, digest: string): store.Tagged {
  return { id, tenant_id: scope.tenant_id, memory_space_id: scope.memory_space_id, actor_person_id: ctx.person_id, source: ctx.source, task_id: ctx.task_id, session_id: ctx.session_id, idempotency_key: key, content_digest: digest };
}

/** Samme nøkkel og samme digest = gjentakelse (raden som den er); samme nøkkel og en annen digest = konflikt (aldri en stille overskriving). */
function replayOrConflict<T extends { readonly content_digest: string }>(existing: T, digest: string, action: string, kind: string): Written<T> {
  if (existing.content_digest !== digest) throw new OutcomeLedgerError("idempotency_conflict");
  return { record: existing, replayed: true, audit: { action, payload: { kind } } };
}
