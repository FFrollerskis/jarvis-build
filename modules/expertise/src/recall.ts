import { z } from "zod";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import type { CacheEntry } from "./cache-key.ts";
import { RISK_CLASSES, type ExpertRisk } from "./pack-schema.ts";
import { IdSchema, IsoDateTimeSchema, RefSchema, VersionIdSchema, assertValidNow, deepFreeze, isoToMs, safeIssueMessage } from "./primitives.ts";

/**
 * WP-EX0c (K13, X51, D-EX-12, plan kap. 17): RECALL-PLANLEGGER. `planRecall(...)` er en REN funksjon som gir en liste handlinger som data - selve utfoerelsen (merke recalled i registeret,
 * tomme cacher, spoerre audit, varsle, opprette review-oppgaver) er EX8. Rekkefoelgen i planen folger planens trinn:
 *   1. marker versjonen recalled og BLOKKER ruting/lasting umiddelbart (foerste handlinger),
 *   2. ugyldiggjoer ALLE cacher og avledede artefakter knyttet til versjonen,
 *   3. rangér konsekvensene fra bruksregisteret (risiko x bruk; en BINDENDE handling, klasse D og BRUK ETTER recall rangeres hoeyest),
 *   4. varsle eierne (per selskap) og opprett review-oppgaver for beslutninger/handlinger som krever det,
 *   5. krev en KORRIGERT kandidatversjon (den recallede versjonen muteres aldri paa stedet),
 *   6. lukking krever evidens for impact-review, erstatning/tilbakerulling og varsler (`evaluateRecallClosure`).
 * IDEMPOTENT: samme input gir samme plan; hver handling har en stabil idempotensnoekkel, saa en gjentatt utfoerelse er uten virkning.
 *
 * Planleggeren feiler LUKKET paa daarlig input (fiks-runde 1, B-M5): ugyldig `now` kaster `RangeError("invalid_now")`; et `recalled_at` som ikke lar seg tolke (eller ligger etter `now`) gir advarselen
 * `invalid_recalled_at` og ALLE hendelser regnes som etter recall (aldri en stille tilbakefalling til `now`, som ville skjult `used_after_recall`); to ULIKE hendelser med samme `event_id` er ugyldige innslag
 * (aldri «foerste vinner»: en godartet `output` kan ikke skjule en bindende klasse D-hendelse); lukking med tom bruksliste krever eksplisitt bekreftelse (`ledger_confirmed_empty`).
 * Fiks-runde 2 (F-B1, F-B4, F-B7): `evaluateRecallClosure` godtar kun noeyaktig `true` som evidens; planleggingen er lineaer i antall hendelser; maalet (`expert_id`, `version_id`, `reason`) valideres
 * (`RangeError("invalid_recall_target:<felt>")`, kun feltnavn); en ikke-tom bruksliste uten et eneste treff advarer `no_matching_usage_events` og krever samme bekreftelse som en tom liste; en hendelse med riktig
 * `version_id` men feil `expert_id` droppes ikke stille, men meldes som ugyldig innslag (`expert_id_mismatch_for_version`).
 */
export const RECALL_REASONS = Object.freeze(["security_incident", "factual_defect", "rights_breach", "scope_contamination", "invalid_anchor", "poisoned_source"] as const);
export type RecallReason = (typeof RECALL_REASONS)[number];

export const USAGE_KINDS = Object.freeze(["output", "recommendation", "decision", "tool_action"] as const);
export type UsageKind = (typeof USAGE_KINDS)[number];

/** Et innslag i bruksregisteret (`expert_usage_events`, hentet fra audit): hvilken versjon ble referert i hvilken beslutning/handling. */
export const UsageEventSchema = z
  .object({
    event_id: IdSchema,
    expert_id: IdSchema,
    version_id: VersionIdSchema,
    kind: z.enum(USAGE_KINDS),
    /** Policy-klasse A-D for en verktoeyhandling; `null` ellers. */
    action_class: z.enum(["A", "B", "C", "D"]).nullable(),
    /** Var handlingen BINDENDE (penger, kontrakt, sletting, publisering, tilgangsendring)? */
    binding: z.boolean(),
    /** Risikoklassen til selve beslutningen/domenet. */
    risk_class: z.enum(RISK_CLASSES),
    company_ref: RefSchema.nullable(),
    at: IsoDateTimeSchema,
    /** Referanse til audit-innslaget/beslutningen (opak). */
    audit_ref: IdSchema
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.kind === "tool_action" && e.action_class === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["action_class"], message: "tool_action_requires_action_class" });
    if (e.kind !== "tool_action" && e.action_class !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["action_class"], message: "action_class_only_for_tool_action" });
    if (e.binding && e.kind !== "tool_action") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["binding"], message: "binding_requires_tool_action" });
  });
export type UsageEvent = z.infer<typeof UsageEventSchema>;

export interface RecallTarget {
  expert_id: string;
  version_id: string;
  risk_class: ExpertRisk;
  /** Naar versjonen ble merket recalled (ISO), eller null hvis den ikke er det ennaa (foerste planlegging). */
  recalled_at: string | null;
}

/** Avledet artefakt (sammendrag, embedding, eksportbunt, delt kopi ...) som hviler paa en eller flere versjoner. */
export interface DerivedArtifactRef {
  artifact_id: string;
  kind: string;
  version_ids: readonly string[];
}

export type CacheRefLike = Pick<CacheEntry<unknown>, "key" | "parts">;

export type ImpactPriority = "critical" | "high" | "normal";
export type ImpactFlag = "binding_action" | "class_d_action" | "class_c_action" | "high_risk" | "used_after_recall";

export interface ImpactRow {
  event_id: string;
  audit_ref: string;
  company_ref: string | null;
  kind: UsageKind;
  impact_score: number;
  priority: ImpactPriority;
  flags: ImpactFlag[];
  /** 1 = alvorligst. */
  rank: number;
}

export type RecallAction =
  | { kind: "mark_recalled"; version_id: string; reason: RecallReason; already_recalled: boolean; idempotency_key: string }
  | { kind: "block_routing_and_loading"; version_id: string; idempotency_key: string }
  | { kind: "invalidate_cache"; cache_key: string; idempotency_key: string }
  | { kind: "invalidate_derived_artifact"; artifact_id: string; artifact_kind: string; idempotency_key: string }
  | { kind: "review_impact"; event_id: string; audit_ref: string; rank: number; priority: ImpactPriority; idempotency_key: string }
  | { kind: "notify_owner"; company_ref: string | null; event_count: number; review_task_count: number; max_priority: ImpactPriority; idempotency_key: string }
  | { kind: "create_review_task"; event_id: string; audit_ref: string; company_ref: string | null; priority: ImpactPriority; idempotency_key: string }
  | { kind: "require_replacement_candidate"; version_id: string; in_place_mutation: false; idempotency_key: string };

export type ClosureRequirement = "impact_review_evidenced" | "replacement_or_rollback_evidenced" | "notifications_evidenced";

export interface RecallPlan {
  expert_id: string;
  version_id: string;
  reason: RecallReason;
  /** Hva EX8 maa spoerre audit om (alle beslutninger/anbefalinger/handlinger som refererte versjonen). */
  audit_query: { expert_id: string; version_id: string };
  /** Handlinger i utfoerelsesrekkefoelge (se toppkommentaren). */
  actions: RecallAction[];
  /** Konsekvenser rangert (rank 1 foerst). */
  impacted: ImpactRow[];
  /** Innslag i bruksregisteret som ikke var gyldige: maa vurderes manuelt (aldri stille). */
  invalid_events: Array<{ index: number; issues: string[] }>;
  warnings: Array<"usage_ledger_empty" | "no_matching_usage_events" | "invalid_usage_events" | "no_caches_listed" | "invalid_recalled_at">;
  /** EN KOPI per plan (aldri den delte konstanten): en kaller som endrer den paavirker ingen annen plan. */
  closure_requirements: readonly ClosureRequirement[];
}

const RISK_WEIGHT: Readonly<Record<ExpertRisk, number>> = deepFreeze({ low: 1, medium: 3, high: 9 });
const KIND_WEIGHT: Readonly<Record<UsageKind, number>> = deepFreeze({ output: 1, recommendation: 2, decision: 4, tool_action: 5 });
const CLASS_WEIGHT: Readonly<Record<"A" | "B" | "C" | "D", number>> = deepFreeze({ A: 1, B: 2, C: 4, D: 8 });
const BINDING_FACTOR = 2;
const AFTER_RECALL_FACTOR = 4;
const PRIORITY_RANK: Readonly<Record<ImpactPriority, number>> = deepFreeze({ critical: 0, high: 1, normal: 2 });

export const CLOSURE_REQUIREMENTS: readonly ClosureRequirement[] = deepFreeze(["impact_review_evidenced", "replacement_or_rollback_evidenced", "notifications_evidenced"] as const);

const key = (version_id: string, kind: string, target: string): string => sha256Hex(`jarvis.expertise.recall/v1\n${version_id}\n${kind}\n${target}`).slice(0, 32);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Konsekvensscore (heltall): risiko x type x handlingsklasse x bindende x bruk-etter-recall. Ren og monoton i hver faktor. */
export function impactScore(event: UsageEvent, usedAfterRecall: boolean): number {
  return RISK_WEIGHT[event.risk_class] * KIND_WEIGHT[event.kind] * (event.action_class === null ? 1 : CLASS_WEIGHT[event.action_class]) * (event.binding ? BINDING_FACTOR : 1) * (usedAfterRecall ? AFTER_RECALL_FACTOR : 1);
}

function classify(event: UsageEvent, usedAfterRecall: boolean): { priority: ImpactPriority; flags: ImpactFlag[] } {
  const flags: ImpactFlag[] = [];
  if (event.binding) flags.push("binding_action");
  if (event.action_class === "D") flags.push("class_d_action");
  if (event.action_class === "C") flags.push("class_c_action");
  if (event.risk_class === "high") flags.push("high_risk");
  if (usedAfterRecall) flags.push("used_after_recall");
  const critical = usedAfterRecall || (event.binding && (event.action_class === "D" || event.risk_class === "high"));
  const high = event.binding || event.risk_class === "high" || event.action_class === "C" || event.action_class === "D";
  return { priority: critical ? "critical" : high ? "high" : "normal", flags };
}

/**
 * Maalet for en recall valideres foer noe planlegges (F-B7): en plan for en ugyldig versjons-id eller en ukjent aarsak ville gitt en vanlig, utfoerbar handlingsliste mot soppel-id-er. Kaster
 * `RangeError("invalid_recall_target:<felt,...>")` med KUN feltnavn (aldri verdiene: en id kan vaere instruksjonslignende tekst eller 200 000 tegn). `recalled_at` valideres bevisst IKKE her
 * (en ugyldig verdi er en advarsel, `invalid_recalled_at`), og `risk_class` er ubrukt.
 */
function assertValidRecallTarget(target: unknown, reason: unknown): void {
  if (typeof target !== "object" || target === null || Array.isArray(target)) throw new RangeError("invalid_recall_target:target");
  const t = target as Record<string, unknown>;
  const bad: string[] = [];
  if (!IdSchema.safeParse(t["expert_id"]).success) bad.push("expert_id");
  if (typeof reason !== "string" || !(RECALL_REASONS as readonly string[]).includes(reason)) bad.push("reason");
  if (!VersionIdSchema.safeParse(t["version_id"]).success) bad.push("version_id");
  if (bad.length > 0) throw new RangeError(`invalid_recall_target:${bad.join(",")}`);
}

export function planRecall(target: RecallTarget, reason: RecallReason, usageLedger: readonly unknown[], caches: readonly CacheRefLike[], derived: readonly DerivedArtifactRef[], ctx: { now: Date }): RecallPlan {
  const nowMs = assertValidNow(ctx.now);
  assertValidRecallTarget(target, reason);
  // `recalled_at` er grensen mellom «foer» og «etter» recall. Null = recallen skjer naa. En verdi som ikke lar seg tolke eller ligger etter `now` er UGYLDIG: da regnes ALLE hendelser som etter recall
  // (kritiske), og planen advarer. Aldri en stille tilbakefalling til `now`: den ville fjernet `used_after_recall` fra hver eneste hendelse.
  let recalledAtMs = nowMs;
  let invalidRecalledAt = false;
  if (target.recalled_at !== null) {
    const parsedAt = typeof target.recalled_at === "string" ? isoToMs(target.recalled_at) : null;
    if (parsedAt === null || parsedAt > nowMs) {
      invalidRecalledAt = true;
      recalledAtMs = Number.NEGATIVE_INFINITY;
    } else recalledAtMs = parsedAt;
  }
  const actions: RecallAction[] = [];

  // 1. Merk og blokker foerst - ingenting annet skal vaere mulig foer ruting/lasting er stengt.
  actions.push({ kind: "mark_recalled", version_id: target.version_id, reason, already_recalled: target.recalled_at !== null, idempotency_key: key(target.version_id, "mark_recalled", target.version_id) });
  actions.push({ kind: "block_routing_and_loading", version_id: target.version_id, idempotency_key: key(target.version_id, "block_routing_and_loading", target.version_id) });

  // 2. Cacher og avledede artefakter (sortert paa id for stabil rekkefoelge, unike).
  const cacheKeys = [...new Set(caches.filter((c) => c.parts.version_id === target.version_id).map((c) => c.key))].sort();
  for (const k of cacheKeys) actions.push({ kind: "invalidate_cache", cache_key: k, idempotency_key: key(target.version_id, "invalidate_cache", k) });
  const artifacts = new Map<string, DerivedArtifactRef>();
  for (const a of derived) if (a.version_ids.includes(target.version_id) && !artifacts.has(a.artifact_id)) artifacts.set(a.artifact_id, a);
  for (const id of [...artifacts.keys()].sort()) {
    const a = artifacts.get(id)!;
    actions.push({ kind: "invalidate_derived_artifact", artifact_id: id, artifact_kind: a.kind, idempotency_key: key(target.version_id, "invalidate_derived_artifact", id) });
  }

  // 3. Konsekvenser fra bruksregisteret: kun hendelser som refererte NETTOPP denne versjonen; ugyldige innslag meldes (aldri stille).
  const invalid: RecallPlan["invalid_events"] = [];
  const valid: Array<{ index: number; e: UsageEvent }> = [];
  usageLedger.forEach((raw, index) => {
    const parsed = UsageEventSchema.safeParse(raw);
    if (!parsed.success) {
      invalid.push({ index, issues: parsed.error.issues.map((i) => `${i.path.join(".")}:${safeIssueMessage(i)}`) });
      return;
    }
    valid.push({ index, e: parsed.data });
  });
  // Samme `event_id`: identiske kopier (en gjentatt rad) er en og samme hendelse. ULIKE hendelser med samme id er tvetydige og velges det aldri mellom (da kunne en godartet `output` skjule en bindende klasse D-hendelse):
  // ALLE hendelsene i gruppen meldes som ugyldige innslag naar minst en av dem gjelder denne versjonen.
  const isTargetEvent = (e: UsageEvent): boolean => e.version_id === target.version_id && e.expert_id === target.expert_id;
  // `push` paa en delt liste per id (aldri `[...liste, ny]`: det kopierte listen for hver hendelse og ga O(n^2); F-B4).
  const groups = new Map<string, Array<{ index: number; e: UsageEvent }>>();
  for (const v of valid) {
    const group = groups.get(v.e.event_id);
    if (group === undefined) groups.set(v.e.event_id, [v]);
    else group.push(v);
  }
  const events = new Map<string, UsageEvent>();
  for (const [eventId, group] of groups) {
    if (!group.some((g) => isTargetEvent(g.e))) {
      // Riktig versjon men FEIL ekspert (F-B7): kan vaere en ekte bruk av den recallede versjonen som er registrert under feil ekspert. Meldes som ugyldig innslag (blokkerer lukking), droppes aldri stille.
      for (const g of group) if (g.e.version_id === target.version_id) invalid.push({ index: g.index, issues: ["expert_id_mismatch_for_version"] });
      continue;
    }
    if (new Set(group.map((g) => canonicalJson(g.e))).size > 1) {
      for (const g of group) invalid.push({ index: g.index, issues: [`conflicting_duplicate_event_id:${eventId}`] });
      continue;
    }
    events.set(eventId, group[0]!.e);
  }
  invalid.sort((a, b) => a.index - b.index);
  const rows = [...events.values()].map((e) => {
    const at = isoToMs(e.at);
    const usedAfter = at !== null && at > recalledAtMs;
    const { priority, flags } = classify(e, usedAfter);
    return { e, score: impactScore(e, usedAfter), priority, flags, at: at ?? 0 };
  });
  rows.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.score - a.score || b.at - a.at || cmp(a.e.event_id, b.e.event_id));
  const impacted: ImpactRow[] = rows.map((r, i) => ({ event_id: r.e.event_id, audit_ref: r.e.audit_ref, company_ref: r.e.company_ref, kind: r.e.kind, impact_score: r.score, priority: r.priority, flags: r.flags, rank: i + 1 }));
  for (const row of impacted) actions.push({ kind: "review_impact", event_id: row.event_id, audit_ref: row.audit_ref, rank: row.rank, priority: row.priority, idempotency_key: key(target.version_id, "review_impact", row.event_id) });

  // 4. Varsle per selskap, og review-oppgave for alt som er `critical`/`high`.
  const byCompany = new Map<string, ImpactRow[]>();
  for (const row of impacted) {
    const list = byCompany.get(row.company_ref ?? "");
    if (list === undefined) byCompany.set(row.company_ref ?? "", [row]);
    else list.push(row);
  }
  const companies = [...byCompany.entries()].map(([ref, list]) => ({
    company_ref: ref === "" ? null : ref,
    list,
    max: list.reduce<ImpactPriority>((m, r) => (PRIORITY_RANK[r.priority] < PRIORITY_RANK[m] ? r.priority : m), "normal"),
    tasks: list.filter((r) => r.priority !== "normal").length
  }));
  companies.sort((a, b) => PRIORITY_RANK[a.max] - PRIORITY_RANK[b.max] || cmp(a.company_ref ?? "", b.company_ref ?? ""));
  for (const c of companies) actions.push({ kind: "notify_owner", company_ref: c.company_ref, event_count: c.list.length, review_task_count: c.tasks, max_priority: c.max, idempotency_key: key(target.version_id, "notify_owner", c.company_ref ?? "") });
  for (const row of impacted) {
    if (row.priority === "normal") continue;
    actions.push({ kind: "create_review_task", event_id: row.event_id, audit_ref: row.audit_ref, company_ref: row.company_ref, priority: row.priority, idempotency_key: key(target.version_id, "create_review_task", row.event_id) });
  }

  // 5. En korrigert kandidat (aldri mutering paa stedet).
  actions.push({ kind: "require_replacement_candidate", version_id: target.version_id, in_place_mutation: false, idempotency_key: key(target.version_id, "require_replacement_candidate", target.version_id) });

  const warnings: RecallPlan["warnings"] = [];
  if (usageLedger.length === 0) warnings.push("usage_ledger_empty");
  // En IKKE-tom liste uten et eneste treff paa denne versjonen kan vaere feil versjon spurt eller en feilet henting: den lukkes aldri uten bekreftelse (F-B7).
  if (usageLedger.length > 0 && impacted.length === 0) warnings.push("no_matching_usage_events");
  if (invalid.length > 0) warnings.push("invalid_usage_events");
  if (caches.length === 0) warnings.push("no_caches_listed");
  if (invalidRecalledAt) warnings.push("invalid_recalled_at");
  return { expert_id: target.expert_id, version_id: target.version_id, reason, audit_query: { expert_id: target.expert_id, version_id: target.version_id }, actions, impacted, invalid_events: invalid, warnings, closure_requirements: [...CLOSURE_REQUIREMENTS] };
}

export interface RecallEvidence {
  /** event_id-er hvis review er gjennomfoert og dokumentert. */
  reviewed_event_ids: readonly string[];
  /** Er erstatning (korrigert versjon) eller tilbakerulling dokumentert? */
  replacement_or_rollback_evidenced: boolean;
  /** company_ref-er (null = uten selskap) der varsel er levert og dokumentert. */
  notified_company_refs: ReadonlyArray<string | null>;
  /**
   * Er det BEKREFTET (av et menneske/en revisjon, ikke antatt) at bruksregisteret virkelig er tomt for denne versjonen? Kreves naar planen advarer `usage_ledger_empty` (tom liste) eller
   * `no_matching_usage_events` (ikke-tom liste uten treff): en slik liste kan like gjerne vaere en feilet henting eller feil versjon spurt som en versjon uten bruk, og en recall lukkes aldri paa en antakelse.
   * Kun noeyaktig `true` teller.
   */
  ledger_confirmed_empty?: boolean;
}

export interface ClosureEvaluation {
  can_close: boolean;
  missing: Array<{ requirement: ClosureRequirement; detail: string }>;
}

/** Plan §17 trinn 8: en recall lukkes KUN naar impact-review, erstatning/tilbakerulling og varsler er evidensert. Manglende evidens = ikke lukket (fail-closed). */
export function evaluateRecallClosure(plan: RecallPlan, evidence: RecallEvidence): ClosureEvaluation {
  const missing: ClosureEvaluation["missing"] = [];
  const reviewed = new Set(evidence.reviewed_event_ids);
  const needReview = plan.actions.filter((a): a is Extract<RecallAction, { kind: "create_review_task" }> => a.kind === "create_review_task");
  for (const t of needReview) if (!reviewed.has(t.event_id)) missing.push({ requirement: "impact_review_evidenced", detail: t.event_id });
  // Kun noeyaktig `true` er evidens (som `ledger_confirmed_empty`): en misformet verdi (`"no"`, `1`, `{}`, `[]`) er sannhetsverdi i JS men beviser ingenting (F-B1).
  if (evidence.replacement_or_rollback_evidenced !== true) missing.push({ requirement: "replacement_or_rollback_evidenced", detail: plan.version_id });
  const notified = new Set(evidence.notified_company_refs);
  for (const a of plan.actions) if (a.kind === "notify_owner" && !notified.has(a.company_ref)) missing.push({ requirement: "notifications_evidenced", detail: a.company_ref ?? "unscoped" });
  // Ugyldige innslag i bruksregisteret maa vaere vurdert foer lukking.
  for (const i of plan.invalid_events) missing.push({ requirement: "impact_review_evidenced", detail: `invalid_event:${i.index}` });
  // Et tomt bruksregister maa vaere BEKREFTET tomt (ikke en feilet henting) foer recallen kan lukkes; det samme gjelder en ikke-tom liste uten et eneste treff paa denne versjonen (F-B7).
  if (plan.warnings.includes("usage_ledger_empty") && evidence.ledger_confirmed_empty !== true) missing.push({ requirement: "impact_review_evidenced", detail: "usage_ledger_empty_not_confirmed" });
  if (plan.warnings.includes("no_matching_usage_events") && evidence.ledger_confirmed_empty !== true) missing.push({ requirement: "impact_review_evidenced", detail: "no_matching_usage_events_not_confirmed" });
  return { can_close: missing.length === 0, missing };
}
