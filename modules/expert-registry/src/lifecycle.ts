import { randomUUID } from "node:crypto";
import type pg from "pg";
import { writeAudit } from "@jarvis/core";
import { ANCHOR_TYPES, anchorRecord, anchorsOf, checkpointMismatch, type AnchorRecord, type Anchors } from "./anchors.ts";
import { RECALL_REASONS, UsageEventSchema, canonicalJson, checkPackForUse, planRecall, sha256Hex, type ExpertPack, type PackUseCheck, type RecallReason } from "./expertise-adapter.ts";
import { FRESHNESS_OUTCOMES, firstBrokenSeq, stateOf, type FreshnessOutcome } from "./chain.ts";
import type { RegistryClock, RegistryVerification } from "./ports.ts";
import { loadVersion } from "./reader.ts";
import {
  anchorRows, chainRows, findTransitionByKey, findUsageEvent, findVersion, inRegistryTx, insertRecallEvent, insertTransition, insertUsageEvent, lockExpert, usageEventsForVersion,
  type ActorMeta, type RegistrySpace, type TransitionDbRow, type UsageEventRow, type VersionRow
} from "./store.ts";
import { actorMetaOf, assertTenantId, type ActorInput } from "./validate.ts";
import { compileRefusalOf, distinctRules, verificationModeOf } from "./verify-gate.ts";
import { Denial, runWrite, versionPayload, writeAnchoredAudit, type Denied } from "./write-common.ts";

/**
 * WP-EX0b del b (punkt 8): ferskhetskontroll, tilbakekalling og bruksregister. Alle er append-only, revidert og uten signatur: ferskhet er en eierregistrert kontroll, tilbakekalling STRAMMER (krever bare bekreftelse i CLI-en) og bruksregisteret er
 * evidens for konsekvensanalysen. Hver overgang skriver et revisjonsanker (se `anchors.ts`) i samme transaksjon.
 */
export interface LifecycleDeps {
  readonly pool: pg.Pool;
  readonly clock: RegistryClock;
}

const BOTH: readonly RegistrySpace[] = ["personal", "business"];
const VERSION_ID = /^exv1_[a-f0-9]{64}$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RECALL_PLAN_DOMAIN = "jarvis.expertise.recall-plan/v1";

/** Kjeden og ankrene for én ekspert, under ekspertlåsen: ankrene først. */
async function lockedState(client: pg.PoolClient, tenantId: string, expertId: string): Promise<{ anchors: Anchors; chain: TransitionDbRow[] }> {
  await lockExpert(client, tenantId, expertId);
  const anchors = anchorsOf(await anchorRows(client, tenantId, ANCHOR_TYPES, expertId));
  return { anchors, chain: await chainRows(client, tenantId, expertId) };
}

const isRecalled = (anchors: Anchors, chain: readonly TransitionDbRow[], versionId: string): boolean =>
  anchors.recalled.has(versionId) || stateOf(chain.filter((t) => t.version_id === versionId).map((t) => t.kind)) === "recalled";

interface Ids {
  readonly expert_id: string;
  readonly version_id: string;
}

/** Ankeret for en ny overgang (genesis = kjedens første avtrykk). */
const anchorOf = (chain: readonly TransitionDbRow[], transition: TransitionDbRow, ids: Ids): AnchorRecord =>
  anchorRecord({ ...ids, seq: transition.seq, entry_hash: transition.entry_hash, genesis_hash: chain[0]?.entry_hash ?? transition.entry_hash });

interface TransitionAudit {
  readonly type: string;
  readonly action: string;
  readonly ids: Ids;
  /** Lukkede koder, tellere, id-er og avtrykk. `subject` (ekspert-id-en) står i et EGET objekt, så skanneren ikke limer den sammen med de andre feltene. */
  readonly payload: Record<string, unknown>;
  readonly anchor: AnchorRecord;
}

/** Revisjonsraden for en overgang, med anker. `false`: ankeret kunne ikke leses tilbake (en egen varselrad skrives, og kalleren bestemmer følgen). */
async function auditTransition(client: pg.PoolClient, tenantId: string, personId: string, meta: ActorMeta, audit: TransitionAudit): Promise<boolean> {
  const subject = { tenant_id: tenantId, person_id: personId };
  const task = meta.task_id === null ? {} : { task_id: meta.task_id };
  const anchored = await writeAnchoredAudit(
    client,
    subject,
    { type: audit.type, decision: "allow", tool_id: "expertise", action: audit.action, capability_class: "B", payload: { subject: { expert_id: audit.ids.expert_id }, version_id: audit.ids.version_id, ...audit.payload }, ...task },
    audit.anchor
  );
  if (!anchored) {
    await writeAudit(client, subject, { type: "expertise.anchor_unverified", decision: "deny", reason: "anchor_unverified", tool_id: "expertise", action: audit.action, capability_class: "B", payload: { version_id: audit.ids.version_id }, ...task });
  }
  return anchored;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Ferskhet
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface FreshnessCheckRequest extends ActorInput {
  readonly tenant_id: string;
  readonly version_id: string;
  /** `verified` | `failed` | `source_changed` (alt annet nektes). */
  readonly outcome: string;
  readonly idempotency_key?: string;
  readonly dry_run?: boolean;
}

export type FreshnessCheckResult =
  | { readonly ok: true; readonly outcome: "recorded" | "already_recorded" | "would_record"; readonly expert_id: string; readonly version_id: string; readonly freshness_outcome: FreshnessOutcome; readonly anchor_unverified?: true }
  | Denied;

const outcomeOf = (value: string): FreshnessOutcome => {
  const found = FRESHNESS_OUTCOMES.find((o) => o === value);
  if (found === undefined) throw new Denial("invalid_input", "outcome");
  return found;
};

/** Ferskhetskontrollen trenger verifikasjonsporten: `verified` gjør en versjon fersk igjen (også for høy risiko). */
export interface FreshnessDeps extends LifecycleDeps {
  readonly verification: RegistryVerification;
}

/**
 * WP-EX4: med verifikasjonen på må versjonen bestå brukskontrollen før den kan merkes `verified` (den kan være registrert eller publisert med flagget av, og claims kan ha utløpt siden). Samme kall som alle
 * brukssteder: publiseringens regler (støtte, datoer, konflikter, konklusjoner, rettigheter og injeksjon); aldring av kilder og råtekstvindu er bare advarsler, siden det er nettopp ferskheten kontrollen gjelder.
 */
function assertVerifiable(pack: ExpertPack, verification: Exclude<RegistryVerification, "off">, now: Date): void {
  let check: PackUseCheck;
  try {
    check = checkPackForUse(pack, { now, support: verification.support });
  } catch {
    throw new Denial("verification_unavailable", "error");
  }
  if (check.ok) return;
  const rules = distinctRules(check);
  throw new Denial("verification_rejected", rules[0], { rules: rules.slice(0, 20), finding_count: check.findings.length });
}

export async function recordFreshnessCheck(deps: FreshnessDeps, request: FreshnessCheckRequest): Promise<FreshnessCheckResult> {
  return runWrite(deps.pool, request, { type: "expertise.freshness_denied", action: "record_freshness", capability_class: "B", payload: versionPayload(request.version_id) }, async (): Promise<FreshnessCheckResult> => {
    assertTenantId(request.tenant_id);
    const meta = actorMetaOf(request);
    const verification = verificationModeOf(deps.verification);
    if (verification === "invalid") throw new Denial("verification_unavailable", "config");
    const outcome = outcomeOf(request.outcome);
    const key = request.idempotency_key ?? `freshness:${randomUUID()}`;
    if (!KEY.test(key)) throw new Denial("invalid_input", "idempotency_key");
    // full re-verifisering: en versjon som ikke kan verifiseres kan heller ikke bekreftes fersk
    const loaded = await loadVersion(deps, request.tenant_id, request.version_id);
    const { row } = loaded;
    if (loaded.state === "recalled") throw new Denial("version_recalled");
    // `failed` og `source_changed` strammer og trenger ikke kontrollen.
    if (outcome === "verified" && verification !== "off") {
      assertVerifiable(loaded.pack, verification, deps.clock.now());
      const changed = compileRefusalOf(row, deps.clock.now());
      if (changed !== null) throw new Denial(changed.code, changed.detail, changed.extra);
    }
    return inRegistryTx(deps.pool, request.tenant_id, [row.memory_space_id], async (client): Promise<FreshnessCheckResult> => {
      const { anchors, chain } = await lockedState(client, request.tenant_id, row.expert_id);
      if (firstBrokenSeq(chain) !== null) throw new Denial("chain_broken");
      if (checkpointMismatch(anchors, row.expert_id, chain)) throw new Denial("chain_broken", "checkpoint");
      if (isRecalled(anchors, chain, row.version_id)) throw new Denial("version_recalled");
      const result = { expert_id: row.expert_id, version_id: row.version_id, freshness_outcome: outcome } as const;
      const existing = await findTransitionByKey(client, request.tenant_id, key);
      if (existing !== null) {
        if (existing.version_id === row.version_id && existing.kind === "freshness_checked" && existing.freshness_outcome === outcome) return { ok: true, outcome: "already_recorded", ...result };
        throw new Denial("idempotency_conflict");
      }
      if (request.dry_run === true) return { ok: true, outcome: "would_record", ...result };
      const transition = await insertTransition(client, request.tenant_id, { expert_id: row.expert_id, version_id: row.version_id, space: row.memory_space_id, kind: "freshness_checked", freshness_outcome: outcome, idempotency_key: key, meta });
      const ids = { expert_id: row.expert_id, version_id: row.version_id };
      const anchored = await auditTransition(client, request.tenant_id, request.person_id, meta, { type: "expertise.freshness_recorded", action: "record_freshness", ids, payload: { outcome }, anchor: anchorOf(chain, transition, ids) });
      // en `verified` uten sjekkpunkt kunne fjernes sporløst: rull tilbake. `failed`/`source_changed` STRAMMER og beholdes (med varsel).
      if (!anchored && outcome === "verified") throw new Denial("anchor_unverified");
      return { ok: true, outcome: "recorded", ...result, ...(anchored ? {} : { anchor_unverified: true as const }) };
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tilbakekalling
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface RecallRequest extends ActorInput {
  readonly tenant_id: string;
  readonly version_id: string;
  /** En av `RECALL_REASONS`. */
  readonly reason: string;
  readonly dry_run?: boolean;
}

export type RecallVersionResult =
  | { readonly ok: true; readonly outcome: "recalled" | "would_recall"; readonly expert_id: string; readonly version_id: string; readonly reason: RecallReason; readonly impact_count: number; readonly review_tasks: number; readonly plan_digest: string; readonly warnings: readonly string[]; readonly anchor_unverified?: true }
  | { readonly ok: true; readonly outcome: "already_recalled"; readonly expert_id: string; readonly version_id: string }
  | Denied;

const reasonOf = (value: string): RecallReason => {
  const found = RECALL_REASONS.find((r) => r === value);
  if (found === undefined) throw new Denial("invalid_input", "reason");
  return found;
};

const usageEventOf = (r: UsageEventRow): Record<string, unknown> => ({
  event_id: r.event_id, expert_id: r.expert_id, version_id: r.version_id, kind: r.kind, action_class: r.action_class, binding: r.binding, risk_class: r.risk_class, company_ref: r.company_ref, at: r.occurred_at, audit_ref: r.audit_ref
});

/** Konsekvensplanen (ren) for en versjon ut fra bruksregisteret. Cacher og avledede artefakter finnes ikke ennå (EX8). */
function planFor(row: VersionRow, reason: RecallReason, usage: readonly UsageEventRow[], now: Date): { impact_count: number; review_tasks: number; plan_digest: string; warnings: readonly string[] } {
  const risk = row.risk_class === "low" || row.risk_class === "medium" ? row.risk_class : "high";
  const plan = planRecall({ expert_id: row.expert_id, version_id: row.version_id, risk_class: risk, recalled_at: null }, reason, usage.map(usageEventOf), [], [], { now });
  return {
    impact_count: plan.impacted.length,
    review_tasks: plan.actions.filter((a) => a.kind === "create_review_task").length,
    plan_digest: sha256Hex(`${RECALL_PLAN_DOMAIN}\n${canonicalJson(plan)}`),
    warnings: [...plan.warnings]
  };
}

/** Endelig tilbakekalling. Krever ingen integritet (stramming må virke også på en skadet versjon) og ingen signatur. Idempotent: allerede tilbakekalt skriver ingenting. */
export async function recallVersion(deps: LifecycleDeps, request: RecallRequest): Promise<RecallVersionResult> {
  return runWrite(deps.pool, request, { type: "expertise.recall_denied", action: "recall_version", capability_class: "B", payload: versionPayload(request.version_id) }, async (): Promise<RecallVersionResult> => {
    assertTenantId(request.tenant_id);
    const meta = actorMetaOf(request);
    if (typeof request.version_id !== "string" || !VERSION_ID.test(request.version_id)) throw new Denial("invalid_input", "version_id");
    const reason = reasonOf(request.reason);
    return inRegistryTx(deps.pool, request.tenant_id, BOTH, async (client): Promise<RecallVersionResult> => {
      const row = await findVersion(client, request.tenant_id, request.version_id);
      if (row === null || row.tenant_id !== request.tenant_id) throw new Denial("version_unknown");
      const { anchors, chain } = await lockedState(client, request.tenant_id, row.expert_id);
      const ids = { expert_id: row.expert_id, version_id: row.version_id };
      if (isRecalled(anchors, chain, row.version_id)) return { ok: true, outcome: "already_recalled", ...ids };
      const plan = planFor(row, reason, await usageEventsForVersion(client, request.tenant_id, row.version_id), deps.clock.now());
      if (request.dry_run === true) return { ok: true, outcome: "would_recall", ...ids, reason, ...plan };
      const recall_id = `recall-${randomUUID().replaceAll("-", "")}`;
      await insertRecallEvent(client, request.tenant_id, { recall_id, ...ids, space: row.memory_space_id, reason, plan_digest: plan.plan_digest, impact_count: plan.impact_count, idempotency_key: `recall:${recall_id}`, meta });
      const transition = await insertTransition(client, request.tenant_id, { ...ids, space: row.memory_space_id, kind: "recalled", recall: { recall_id, reason }, idempotency_key: `recall:${recall_id}`, meta });
      const anchored = await auditTransition(client, request.tenant_id, request.person_id, meta, {
        type: "expertise.version_recalled", action: "recall_version", ids,
        payload: { recall_id, reason, impact_count: plan.impact_count, review_tasks: plan.review_tasks, plan_digest: plan.plan_digest, warnings: plan.warnings }, anchor: anchorOf(chain, transition, ids)
      });
      // stramming avbrytes ALDRI: uten sjekkpunkt gjelder tilbakekallingen fortsatt (overgangsraden), men eieren varsles
      return { ok: true, outcome: "recalled", ...ids, reason, ...plan, ...(anchored ? {} : { anchor_unverified: true as const }) };
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Bruksregisteret (kalles av EX1; ingen CLI-kommando)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface UsageRequest extends ActorInput {
  readonly tenant_id: string;
  /** Et `UsageEvent` (bibliotekets skjema; ubetrodd input valideres). */
  readonly event: unknown;
  readonly dry_run?: boolean;
}

export type UsageResult = { readonly ok: true; readonly outcome: "recorded" | "already_recorded" | "would_record"; readonly event_id: string } | Denied;

/** Registrerer at en versjon ble brukt (append-only; `audit_ref` påkrevd). Tillatt også etter tilbakekalling: konsekvensanalysen trenger det. */
export async function recordUsageEvent(deps: LifecycleDeps, request: UsageRequest): Promise<UsageResult> {
  return runWrite(deps.pool, request, { type: "expertise.usage_denied", action: "record_usage", capability_class: "B" }, async (): Promise<UsageResult> => {
    assertTenantId(request.tenant_id);
    const meta = actorMetaOf(request);
    const parsed = UsageEventSchema.safeParse(request.event);
    if (!parsed.success) throw new Denial("invalid_input", "usage_event");
    const e = parsed.data;
    const event = { event_id: e.event_id, expert_id: e.expert_id, version_id: e.version_id, kind: e.kind, action_class: e.action_class, binding: e.binding, risk_class: e.risk_class, company_ref: e.company_ref, occurred_at: e.at, audit_ref: e.audit_ref };
    return inRegistryTx(deps.pool, request.tenant_id, BOTH, async (client): Promise<UsageResult> => {
      const row = await findVersion(client, request.tenant_id, e.version_id);
      if (row === null || row.tenant_id !== request.tenant_id) throw new Denial("version_unknown");
      if (row.expert_id !== e.expert_id) throw new Denial("invalid_input", "expert_id");
      const existing = await findUsageEvent(client, request.tenant_id, e.event_id);
      if (existing !== null) {
        const stored: Record<string, unknown> = { ...existing };
        delete stored["tenant_id"];
        if (canonicalJson(stored) === canonicalJson(event)) return { ok: true, outcome: "already_recorded", event_id: e.event_id };
        throw new Denial("idempotency_conflict");
      }
      if (request.dry_run === true) return { ok: true, outcome: "would_record", event_id: e.event_id };
      await insertUsageEvent(client, request.tenant_id, row.memory_space_id, event, meta);
      return { ok: true, outcome: "recorded", event_id: e.event_id };
    });
  });
}
