import { createHash } from "node:crypto";
import { canonicalStringify, type JsonValue } from "@jarvis/contracts";
import { containsSecret } from "@jarvis/core";
import type { BudgetCaps, Constitution, EvChangeClass } from "../constitution.ts";
import { protectionKey } from "../policy.ts";
import { isChangeKind, minimumClassForKind, type ChangeKind } from "./change-kind.ts";
import { classRank } from "./common.ts";
import { classifyRawDiff, parseRawDiffZ } from "./diff-paths.ts";
import { decideRelease, needsCanary, NEXT_STAGE, type DeployUsage, type ReleaseStage, type SystemSignals } from "./release-gate.ts";

/**
 * WP-EV8 del a (HF2 §15): utgivelsesregisterets RENE regler (ingen database, ingen klokke, ingen miljø). `decideRelease` er den eneste regelmotoren for freeze, budsjett, review, eval, typegulv og rekkefølge;
 * her ligger kun de ekstra forutsetningene registeret selv håndhever (verifisert konstitusjon, godkjenningsvei for E2, rollback, helse og canary-evidens), alle fail-closed: det som ikke er målt, blokkerer.
 * Ingenting her utfører, deployer eller ruller tilbake noe (selvendring er frosset, D-397).
 */
export const RELEASE_STAGES: readonly ReleaseStage[] = Object.freeze(["shadow", "staging", "canary", "full"]);
/** Trinnene som er en utrulling til produksjon og derfor bruker av deploy-budsjettet (shadow og staging er ikke produksjon). */
export const DEPLOYING_STAGES: readonly ReleaseStage[] = Object.freeze(["canary", "full"]);
export type ReleaseClass = Exclude<EvChangeClass, "E3">;
export const RELEASE_CLASSES: readonly ReleaseClass[] = Object.freeze(["E0", "E1", "E2"]);
export type ReleaseEventType = "planned" | "advanced" | "refused" | "deploy" | "rollback" | "manifest" | "abandoned";
export const RELEASE_EVENT_TYPES: readonly ReleaseEventType[] = Object.freeze(["planned", "advanced", "refused", "deploy", "rollback", "manifest", "abandoned"]);
export type ReleaseHealth = "healthy" | "unhealthy" | "unknown";
export const RELEASE_HEALTH: readonly ReleaseHealth[] = Object.freeze(["healthy", "unhealthy", "unknown"]);
/** Lukket liste over årsaker til en registrert tilbakerulling (ingen fritekst: ingenting sensitivt kan havne i den uforanderlige loggen). */
export const ROLLBACK_REASONS: readonly string[] = Object.freeze(["eval_regression", "error_spike", "latency_breach", "cost_spike", "data_quality_breach", "security_alarm", "health_check_failed", "owner_decision"]);
export const MAX_EVIDENCE_CHARS = 20_000;
export const MAX_MANIFEST_SERVICES = 32;
/** Vist ved enhver LKG som er en grunnlinje (manifest uten utgivelse): den har ikke gått gjennom trinnene. */
export const LKG_ATTESTED_NOTE_NO = "attestert av eier, ikke gått gjennom trinnene";
/** Vist ved eval-beviset (CLI og senter): det binder ikke kandidatens kode, og app-rollen kan skrive eval-tabellene. */
export const EVAL_ATTESTATION_NOTE_NO = "eval-beviset er eierens attestasjon (kandidatkoden er ikke bundet) og bare så pålitelig som app-rollen, som kan skrive eval-tabellene";
/** FORSLAG (eier avgjør): absolutt gulv for kandidatens kvalitet (0..1) i gullstandarden. «Ingen regresjon» alene ville godtatt en kandidat som er like dårlig som dagens. */
export const MIN_CANDIDATE_QUALITY = 0.8;

export const isGitSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
export const isImageId = (v: unknown): v is string => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
export const isConfigHash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const isMigrationHead = (v: unknown): v is string => typeof v === "string" && /^[0-9]{3}_[a-z0-9_]{1,80}(\.sql)?$/.test(v);
export const isServiceName = (v: unknown): v is string => typeof v === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(v);
export const isReleaseId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export const isEvalComparisonId = (v: unknown): v is string => typeof v === "string" && /^evc_[0-9a-f]{32}$/.test(v);
export const isStage = (v: unknown): v is ReleaseStage => typeof v === "string" && (RELEASE_STAGES as readonly string[]).includes(v);
/** En review-referanse er en kort henvisning (f.eks. `pr-170`) som lagres UFORANDERLIG: noe som ligner en hemmelighet avvises. */
export const isReviewRef = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$/.test(v) && !containsSecret(v);

/** Kanonisk evidenstekst (sorterte nøkler). For lang tekst kastes i stedet for å kuttes: en avkortet evidens ville vært en annen evidens. */
export function evidenceText(value: Record<string, JsonValue>): string {
  const text = canonicalStringify(value);
  if (text.length > MAX_EVIDENCE_CHARS) throw new Error("release_evidence_too_large");
  return text;
}

/** Samme formel som `release_event_hash` i migrasjon 288 (uavhengig implementasjon: kjeden verifiseres to veier). */
export function releaseEventHash(row: { prev_hash: string; seq: number; release_id: string | null; event_type: string; stage: string | null; actor: string; evidence: string; at_text: string }): string {
  return createHash("sha256")
    .update([row.prev_hash, String(row.seq), row.release_id ?? "", row.event_type, row.stage ?? "", row.actor, row.evidence, row.at_text].join("\x1f"), "utf8")
    .digest("hex");
}

export interface ManifestContent {
  readonly release_id: string | null;
  readonly git_sha: string;
  readonly images: Readonly<Record<string, string>>;
  readonly config_hash: string;
  readonly migration_head: string;
  readonly health: ReleaseHealth;
  readonly lkg: boolean;
}

/** Avtrykket av et manifest (kanonisk JSON): står i kjeden, så en endret manifest-rad oppdages av kjedekontrollen. */
export function manifestDigest(m: ManifestContent): string {
  const content = { release_id: m.release_id, git_sha: m.git_sha, images: { ...m.images }, config_hash: m.config_hash, migration_head: m.migration_head, health: m.health, lkg: m.lkg };
  return createHash("sha256").update(canonicalStringify(content), "utf8").digest("hex");
}

/** Formfeil i et manifest (lukkede koder). Tom liste = gyldig. En LKG-rad krever frisk helsedom. */
export function manifestProblems(m: { release_id?: unknown; git_sha?: unknown; images?: unknown; config_hash?: unknown; migration_head?: unknown; health?: unknown; lkg?: unknown }): string[] {
  const problems: string[] = [];
  if (m.release_id !== null && m.release_id !== undefined && !isReleaseId(m.release_id)) problems.push("release_id_invalid");
  if (!isGitSha(m.git_sha)) problems.push("git_sha_invalid");
  const images = m.images;
  if (images === null || typeof images !== "object" || Array.isArray(images)) problems.push("images_invalid");
  else {
    const entries = Object.entries(images as Record<string, unknown>);
    if (entries.length === 0 || entries.length > MAX_MANIFEST_SERVICES || entries.some(([name, id]) => !isServiceName(name) || !isImageId(id))) problems.push("images_invalid");
  }
  if (!isConfigHash(m.config_hash)) problems.push("config_hash_invalid");
  if (!isMigrationHead(m.migration_head)) problems.push("migration_head_invalid");
  if (!(RELEASE_HEALTH as readonly unknown[]).includes(m.health)) problems.push("health_invalid");
  if (typeof m.lkg !== "boolean") problems.push("lkg_invalid");
  else if (m.lkg && m.health !== "healthy") problems.push("lkg_requires_healthy");
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Plan (ny utgivelse)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
export type PlanDecision =
  | { readonly ok: true; readonly git_sha: string; readonly change_class: ReleaseClass; readonly kind: ChangeKind; readonly needs_canary: boolean }
  | { readonly ok: false; readonly reasons: string[] };

/** En tidligere utgivelse av SAMME commit slik registeret har den. */
export interface EarlierRelease {
  readonly change_class: ReleaseClass;
  readonly stage: ReleaseStage;
  readonly abandoned: boolean;
  /** Commiten er rullet tilbake etter at utgivelsen ble planlagt (uansett hvilken utgivelse av commiten som ble rullet tilbake). */
  readonly rolled_back: boolean;
}

/** Åpen = kan fortsatt gå videre: ikke i `full`, ikke forlatt og ikke stoppet av en tilbakerulling. */
export const isOpenRelease = (r: Pick<EarlierRelease, "stage" | "abandoned" | "rolled_back">): boolean => r.stage !== "full" && !r.abandoned && !r.rolled_back;

/**
 * Registerets egne krav til en NY utgivelse av en commit som finnes fra før: ingen andre kan stå åpen, og klassen kan aldri senkes under en tidligere utgivelse (også forlatte og tilbakerullede) - ellers
 * kunne en endring meldt som E2 gå gjennom på nytt som E0.
 */
export function earlierReleaseProblems(earlier: readonly EarlierRelease[], changeClass: ReleaseClass): string[] {
  const problems: string[] = [];
  if (earlier.some(isOpenRelease)) problems.push("sha_has_open_release");
  const floor = earlier.reduce<ReleaseClass | null>((highest, r) => (highest === null || classRank(r.change_class) > classRank(highest) ? r.change_class : highest), null);
  if (floor !== null && classRank(changeClass) < classRank(floor)) problems.push(`sha_requires_at_least_${floor.toLowerCase()}`);
  return problems;
}

/** En registrert utrulling er autorisert KUN når utgivelsen står i nettopp det trinnet og fortsatt er levende (ikke tilbakerullet og ikke forlatt). */
export const isDeployAuthorized = (releaseStage: ReleaseStage, deployStage: ReleaseStage, state: { readonly rolled_back: boolean; readonly abandoned: boolean }): boolean =>
  releaseStage === deployStage && !state.rolled_back && !state.abandoned;

/** E3 avvises alltid; klassen kan ikke ligge under typens gulv (`KIND_MINIMUM_CLASS`, samme tabell som utrullingsporten). */
export function decidePlan(input: { git_sha: unknown; change_class: unknown; kind: unknown }): PlanDecision {
  const reasons: string[] = [];
  if (!isGitSha(input.git_sha)) reasons.push("git_sha_invalid");
  const known = (RELEASE_CLASSES as readonly unknown[]).includes(input.change_class);
  if (input.change_class === "E3") reasons.push("e3_forbidden");
  else if (!known) reasons.push("class_invalid");
  if (!isChangeKind(input.kind)) reasons.push("kind_unknown");
  else {
    const floor = minimumClassForKind(input.kind);
    if (known && classRank(input.change_class as ReleaseClass) < classRank(floor)) reasons.push(`kind_requires_at_least_${floor.toLowerCase()}`);
  }
  if (reasons.length > 0) return { ok: false, reasons };
  const change_class = input.change_class as ReleaseClass;
  const kind = input.kind as ChangeKind;
  return { ok: true, git_sha: input.git_sha as string, change_class, kind, needs_canary: needsCanary(kind, change_class) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Deploy-budsjett (UTC-time og UTC-døgn)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
export interface BudgetEvent {
  readonly seq: number;
  readonly event_type: "advanced" | "deploy";
  readonly release_id: string | null;
  readonly stage: ReleaseStage | null;
  readonly change_class: ReleaseClass | null;
  readonly at: Date;
}

export const utcHourStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
export const utcDayStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/**
 * Forbruket i inneværende UTC-time og -døgn: et autorisert trinnskifte til `canary`/`full` og en registrert utrulling teller hver for seg per (utgivelse, trinn), og det høyeste av de to antallene gjelder
 * (en autorisert og deretter registrert utrulling telles én gang, to registreringer to ganger). Hendelser uten klokke eller med klokke etter vinduets start (også «fra fremtiden», klokkeskjevhet) teller med: aldri for lite.
 * E1 auto-merge: antall ulike E1-utgivelser som har gått inn i et utrullingstrinn i døgnet. Når en utgivelse vurderes, teller den ikke mot seg selv (`excludeFromAutoMerge`): ellers ville grensen 1 stoppet
 * den samme utgivelsen fra å gå fra canary til full. Utrullingene selv teller alltid.
 */
export function computeDeployUsage(events: readonly BudgetEvent[], now: Date, options: { readonly excludeFromAutoMerge?: string } = {}): DeployUsage {
  const count = (since: number): { total: number; e1: number } => {
    const perKey = new Map<string, { advanced: number; deploy: number; e1: boolean }>();
    for (const e of events) {
      if (e.stage === null || !DEPLOYING_STAGES.includes(e.stage)) continue;
      const at = e.at.getTime();
      if (Number.isFinite(at) && at < since) continue;
      const key = `${e.release_id ?? `event:${e.seq}`}|${e.stage}`;
      const slot = perKey.get(key) ?? { advanced: 0, deploy: 0, e1: false };
      slot[e.event_type] += 1;
      if (e.change_class === "E1") slot.e1 = true;
      perKey.set(key, slot);
    }
    let total = 0;
    const e1 = new Set<string>();
    for (const [key, slot] of perKey) {
      total += Math.max(slot.advanced, slot.deploy);
      const id = key.slice(0, key.indexOf("|"));
      if (slot.e1 && id !== options.excludeFromAutoMerge) e1.add(id);
    }
    return { total, e1: e1.size };
  };
  const day = count(utcDayStart(now).getTime());
  return { deploys_today: day.total, deploys_this_hour: count(utcHourStart(now).getTime()).total, auto_merges_today: day.e1 };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Trinnskifte
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
export type ConstitutionFact =
  | { readonly verified: true; readonly version: number; readonly digest: string; readonly caps: Pick<BudgetCaps, "max_deploys_per_day" | "max_deploys_per_hour" | "max_auto_merges_per_day"> }
  | { readonly verified: false; readonly code: string };

/** Eval-evidensen for kandidaten, avledet av eval-laben (aldri en innsendt boolean). */
export type EvalFact = { readonly ok: true; readonly comparison_id: string } | { readonly ok: false; readonly code: string };

export interface AdvanceFacts {
  readonly change_class: ReleaseClass;
  readonly kind: ChangeKind;
  readonly stage: ReleaseStage;
  readonly signals: SystemSignals;
  readonly constitution: ConstitutionFact;
  readonly usage: DeployUsage;
  /** Finnes en frisk last-known-good (annen commit enn kandidaten) uten senere dårlig dom eller tilbakerulling? */
  readonly lkg_stored: boolean;
  readonly evals: EvalFact;
  /** Attestert uavhengig review (referanse oppgitt av eieren). */
  readonly review_attested: boolean;
  /** Trinnet eieren ber om (`--to`): må være nøyaktig det neste, så en gjentatt kommando aldri flytter to trinn. */
  readonly expected_to: ReleaseStage;
  /** Commiten er rullet tilbake etter at utgivelsen ble planlagt (gjelder alle utgivelser av samme commit). */
  readonly rolled_back: boolean;
  readonly abandoned: boolean;
  /** Helsedommen i utgivelsens SISTE manifest; `null` = ingen manifest. */
  readonly latest_health: ReleaseHealth | null;
  /** Autorisert canary-utrulling registrert, og et friskt manifest registrert etter den. */
  readonly canary: { readonly deployed: boolean; readonly healthy_after: boolean };
}

export interface AdvanceDecision {
  readonly allowed: boolean;
  readonly from: ReleaseStage;
  /** Trinnet som ble vurdert (neste i rekkefølgen), `null` når utgivelsen allerede er `full`. */
  readonly target: ReleaseStage | null;
  readonly needs_canary: boolean;
  readonly reasons: string[];
}

/** Uten en verifisert konstitusjon finnes ingen grenser: `NaN` er aldri «innenfor» (`decideRelease`), så budsjettet er utømt til eieren har signert. */
const UNKNOWN_CAPS = Object.freeze({ max_deploys_per_day: Number.NaN, max_deploys_per_hour: Number.NaN, max_auto_merges_per_day: Number.NaN });

export function decideAdvance(f: AdvanceFacts): AdvanceDecision {
  const verdict = decideRelease({
    change_class: f.change_class,
    kind: f.kind,
    stage: f.stage,
    // E2 godkjennes KUN av et signert godkjenningsobjekt; det finnes ingen produksjonsvei til å lage ett for en utgivelse (DEFERRED), så porten får aldri «godkjent».
    owner_approved: false,
    last_known_good_stored: f.lkg_stored === true,
    signals: f.signals,
    usage: f.usage,
    budget: f.constitution.verified ? f.constitution.caps : UNKNOWN_CAPS,
    evals_passed: f.evals.ok === true,
    independent_review: f.review_attested === true
  });
  const target = NEXT_STAGE[f.stage] ?? null;
  const reasons = [...verdict.reasons];
  if (f.constitution.verified !== true) reasons.push("freeze:constitution_unverified");
  if (target === null) reasons.push("already_full");
  else if (f.expected_to !== target) reasons.push("advance_stage_mismatch");
  if (classRank(f.change_class) >= classRank("E2")) reasons.push("approval_flow_not_wired");
  if (f.rolled_back !== false) reasons.push("release_rolled_back");
  if (f.abandoned !== false) reasons.push("release_abandoned");
  if (f.latest_health !== null && f.latest_health !== "healthy") reasons.push("release_unhealthy");
  if (target === "full" && verdict.needs_canary) {
    if (f.canary.deployed !== true) reasons.push("canary_not_recorded");
    else if (f.canary.healthy_after !== true) reasons.push("canary_health_missing");
  }
  if (!f.evals.ok) reasons.push(f.evals.code);
  return { allowed: reasons.length === 0, from: f.stage, target, needs_canary: verdict.needs_canary, reasons };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Innholdet (WP-EV8 del b): hva utrullingen faktisk endrer, målt av den BETRODDE konstitusjonen på rå git-diff mot LKG
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
/**
 * Selve utgivelsesplanet (utføreren og de andre driftsskriptene eieren kjører på verten, registerets CLI, porten, konstitusjonen og frys-regelen): en endring her rulles kun ut for hånd, ellers kunne
 * kandidaten svekke porten som skal vurdere neste utrulling.
 */
const RELEASE_PLANE_PATHS: readonly RegExp[] = Object.freeze([
  /^ops\//, /^apps\/api\/src\/release-/, /^modules\/.*\/evolution\/(?:release-|diff-paths\.)/, /^packages\/contracts\/src\/change-freeze\./, /^config\/evolution\//
]);
const MIGRATION_PATH = /^modules\/core\/src\/db\/migrations\/.+\.sql$/;

export interface ReleaseContent {
  /** Klassen konstitusjonen gir for ALLE berørte stier (`classifyRawDiff`). */
  readonly change_class: EvChangeClass;
  /** Antall berørte stier i selve utgivelsesplanet, og antall berørte migrasjonsfiler. */
  readonly release_plane: number;
  readonly migrations: number;
}

/** `null` = utdataen kan ikke tolkes: ukjent innhold, og da går ingenting ut. */
export function releaseContent(constitution: Pick<Constitution, "classify">, rawDiff: string): ReleaseContent | null {
  const parsed = parseRawDiffZ(rawDiff);
  if (parsed === null) return null;
  const keys = parsed.paths.map(protectionKey);
  return {
    change_class: classifyRawDiff(constitution, rawDiff),
    release_plane: keys.filter((key) => RELEASE_PLANE_PATHS.some((rx) => rx.test(key))).length,
    migrations: keys.filter((key) => MIGRATION_PATH.test(key)).length
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Utrulling (WP-EV8 del b): vurderingen utføreren på verten må bestå FØR den rører containere. Reglene bor her, aldri i `ops/release`.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
export interface DeployFacts {
  readonly change_class: ReleaseClass;
  readonly kind: ChangeKind;
  /** Trinnet utgivelsen står i nå. */
  readonly release_stage: ReleaseStage;
  /** Trinnet eieren vil rulle ut til. */
  readonly deploy_stage: ReleaseStage;
  readonly rolled_back: boolean;
  readonly abandoned: boolean;
  readonly latest_health: ReleaseHealth | null;
  /** Finnes en frisk last-known-good (annen commit enn kandidaten)? */
  readonly lkg_stored: boolean;
  readonly signals: SystemSignals;
  readonly constitution: ConstitutionFact;
  /** Forbruket MED denne utrullingen lagt til; auto-merge-tallet teller ikke utgivelsen selv. */
  readonly usage_after: DeployUsage;
  readonly evals: EvalFact;
  readonly review_attested: boolean;
  /** Hva utrullingen endrer i forhold til LKG; `null` = ikke målt. */
  readonly content: ReleaseContent | null;
  /** Er registerets LKG fortsatt den innholdet ble målt mot? */
  readonly lkg_unchanged: boolean;
}

export function decideDeploy(f: DeployFacts): { readonly allowed: boolean; readonly reasons: string[] } {
  const reasons: string[] = [];
  if (!DEPLOYING_STAGES.includes(f.deploy_stage)) reasons.push("deploy_stage_not_supported");
  else if (f.release_stage !== f.deploy_stage) reasons.push("deploy_stage_not_authorized");
  if (f.rolled_back !== false) reasons.push("release_rolled_back");
  if (f.abandoned !== false) reasons.push("release_abandoned");
  if (f.constitution.verified !== true) reasons.push("freeze:constitution_unverified");
  // Frys, budsjett, eval, review, E2-godkjenning, LKG og typegulv avgjøres av samme regelmotor som trinnskiftene. `usage_after` teller MED denne utrullingen (lov t.o.m. grensen); motoren spør om
  // plass til én til, så den får tallet før tillegget. E1 auto-merge teller aldri utgivelsen selv.
  const { deploys_today, deploys_this_hour, auto_merges_today } = f.usage_after;
  const verdict = decideRelease({
    change_class: f.change_class, kind: f.kind, stage: f.release_stage, owner_approved: false, last_known_good_stored: f.lkg_stored === true, signals: f.signals,
    usage: { deploys_today: deploys_today - 1, deploys_this_hour: deploys_this_hour - 1, auto_merges_today },
    budget: f.constitution.verified ? f.constitution.caps : UNKNOWN_CAPS, evals_passed: f.evals.ok === true, independent_review: f.review_attested === true
  });
  reasons.push(...verdict.reasons);
  if (!f.evals.ok) reasons.push(f.evals.code);
  if (classRank(f.change_class) >= classRank("E2")) reasons.push("approval_flow_not_wired");
  if (f.latest_health !== null && f.latest_health !== "healthy") reasons.push("release_unhealthy");
  // Den erklærte klassen er eierens påstand: den holdes mot det commiten faktisk endrer.
  if (f.content === null) reasons.push("content_class_unknown");
  else {
    if (classRank(f.content.change_class) > classRank(f.change_class)) reasons.push("declared_class_below_content");
    if (f.content.release_plane > 0) reasons.push("release_plane_change_requires_manual_update");
    if (f.content.migrations > 0 && classRank(f.change_class) < classRank("E2")) reasons.push("migrations_require_class_e2");
    if (f.lkg_unchanged !== true) reasons.push("lkg_changed_since_preflight");
  }
  return { allowed: reasons.length === 0, reasons };
}
