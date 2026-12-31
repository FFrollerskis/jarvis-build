// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { createHash } from "node:crypto";
import { containsSecret } from "@jarvis/core";
import type { DataSensitivity } from "@jarvis/contracts";
import {
  GAP_ID_TEXT, GAP_IMPACTS, GAP_URGENCIES, REF_FORMAT, SENSITIVITY_RANK, isGapSpace,
  type GapCandidate, type GapImpact, type GapScope, type GapSensitivity, type GapSourceKind, type GapSpace, type GapTrigger, type GapUrgency
} from "./types.ts";

/**
 * WP-JX7a: DETEKTOREN. En REN funksjon (fakta inn, kandidater ut): ingen I/O, ingen klokke, ingen tilfeldighet, ingen modell. Alle avgjørelser står her, så de kan bevises uten database:
 *  - kun betrodde hendelser (`trusted`/`internal`) teller, og et ukjent tillitsnivå er ubetrodd;
 *  - helse og gjesterom utelates helt, et ukjent område gjettes aldri (hullet droppes);
 *  - `SECRET_RESTRICTED` og ukjent sensitivitet utelates helt;
 *  - gjentatt feil krever terskelen innenfor vinduet, og samme signal teller bare én gang;
 *  - samme hull (samme person, område og gjenstand) gis bare én kandidat, med høyeste virkning og hastegrad;
 *  - spørsmålsteksten er en mal med identifikatorer fra registeret, aldri tekst fra en hendelse, jobb, verktøyutførelse eller kunnskapskilde.
 */

/** Felles for alle signalslag. `at_ms` er når signalet skjedde; `space` er `null` når området er ukjent. */
interface FactBase {
  readonly signal_id: string;
  readonly space: string | null;
  readonly person_id: string | null;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly at_ms: number;
}

export type GapFact =
  | (FactBase & {
      readonly kind: "knowledge_needed";
      readonly trust_level: string | null;
      readonly question_ref: string;
      readonly trigger: GapTrigger;
      readonly impact: GapImpact;
      readonly urgency: GapUrgency;
    })
  /** `tool_sensitivity` utelatt = ukjent verktøy. `task_sensitivity` er jobbens (utelatt = kan ikke bestemmes): det strengeste av de to gjelder. */
  | (FactBase & { readonly kind: "tool_failure"; readonly tool_id: string; readonly action: string; readonly tool_sensitivity: DataSensitivity | undefined; readonly task_sensitivity: DataSensitivity | undefined })
  /** `signal_id` = jobb-id. `task_sensitivity` utelatt = kan ikke bestemmes. */
  | (FactBase & { readonly kind: "task_failure"; readonly agent_profile: string | null; readonly task_sensitivity: DataSensitivity | undefined })
  /** `at_ms` = når kilden ble ugyldiggjort, eller målepunktet (sist oppdatert). `source_instance_id` digesteres alltid (kan være en filsti eller en konto-etikett). */
  | (FactBase & { readonly kind: "knowledge_source"; readonly source_type: string; readonly source_instance_id: string; readonly state: "invalidated" | "stale" });

export type SkipReason =
  | "untrusted" | "restricted_space" | "unknown_space" | "restricted_sensitivity" | "unknown_tool" | "unknown_sensitivity" | "secret" | "invalid" | "outside_window" | "below_threshold" | "duplicate";

export const SKIP_REASONS: readonly SkipReason[] = Object.freeze([
  "untrusted", "restricted_space", "unknown_space", "restricted_sensitivity", "unknown_tool", "unknown_sensitivity", "secret", "invalid", "outside_window", "below_threshold", "duplicate"
]);

export interface DetectorThresholds {
  /** Hvor gamle `KnowledgeNeeded`-hendelser som fortsatt leses. */
  readonly event_window_ms: number;
  /** Antall FEILEDE utførelser/jobber av samme slag før det regnes som et hull. */
  readonly failure_threshold: number;
  readonly tool_failure_window_ms: number;
  readonly task_failure_window_ms: number;
  /** En kunnskapskilde uten vellykket synk så lenge regnes som foreldet. */
  readonly stale_after_ms: number;
  /** En ugyldiggjøring må ha stått så lenge (en utløpt delta-markør ryddes normalt av neste synk). */
  readonly invalidated_after_ms: number;
  /** Klokkeskjev mellom database og prosess: et signal litt «frem i tid» regnes fortsatt med. */
  readonly clock_skew_ms: number;
}

const DAY_MS = 86_400_000;

export const DEFAULT_THRESHOLDS: DetectorThresholds = Object.freeze({
  event_window_ms: 14 * DAY_MS,
  failure_threshold: 3,
  tool_failure_window_ms: DAY_MS,
  task_failure_window_ms: 7 * DAY_MS,
  stale_after_ms: 14 * DAY_MS,
  invalidated_after_ms: DAY_MS,
  clock_skew_ms: 300_000
});

export interface DetectorContext {
  readonly now_ms: number;
  /** Korrelasjons-id for avledede signaler uten jobb eller økt (CLAUDE.md regel 4: alt merkes). */
  readonly run_session_id: string;
  /** Personen et signal uten egen person tilskrives (eieren). */
  readonly default_person_id: string;
  /** Sensitivitetsgulvet området selv gir (samme regel som modellgatewayen). */
  readonly spaceSensitivity: (space: GapSpace) => DataSensitivity;
  readonly thresholds?: DetectorThresholds;
}

export interface DetectionResult {
  readonly candidates: readonly GapCandidate[];
  readonly skipped: Readonly<Record<SkipReason, number>>;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const digestOf = (parts: readonly (string | number)[]): string => sha256(JSON.stringify(parts));

/** Kilde-digesten for en `KnowledgeNeeded`-hendelse. SQL-en som utelater allerede behandlede hendelser regner ut NØYAKTIG det samme (testet mot hverandre). */
export const eventSourceDigest = (eventId: string): string => sha256(`knowledge_needed_event\n${eventId}`);
/** Gjenstands-digesten for en kunnskapskilde. Sletteplanen (kildesletting) regner ut NØYAKTIG det samme i SQL (testet mot hverandre). */
export const knowledgeSourceSubjectDigest = (sourceType: string, sourceInstanceId: string): string => sha256(`knowledge_source\n${sourceType}\n${sourceInstanceId}`);

const TOOL_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const SOURCE_TYPE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

const EVENT_QUESTION: Readonly<Record<GapTrigger, string>> = Object.freeze({
  capture_gap: "Læringslaget har registrert at kunnskap mangler for et spørsmål (se referansen).",
  task_failure: "En jobb feilet fordi kunnskap mangler (se referansen).",
  recall_replacement: "Tilbakekalt kunnskap trenger en erstatning (se referansen).",
  practice_gap: "Det er avdekket et gap mellom praksis og kunnskapsgrunnlaget (se referansen)."
});

export const scopeOfSpace = (space: GapSpace): GapScope => (space === "business" || space === "project" ? "company" : "private");

/** Det strengeste av to nivåer. Et ukjent nivå regnes som det strengeste (hullet utelates), aldri som det mildeste. */
function strictest(a: DataSensitivity, b: DataSensitivity): DataSensitivity {
  if (!Object.hasOwn(SENSITIVITY_RANK, a) || !Object.hasOwn(SENSITIVITY_RANK, b)) return "SECRET_RESTRICTED";
  return SENSITIVITY_RANK[a] >= SENSITIVITY_RANK[b] ? a : b;
}

const rankOf = <T extends string>(list: readonly T[], value: T): number => list.indexOf(value);
const higher = <T extends string>(list: readonly T[], a: T, b: T): T => (rankOf(list, b) > rankOf(list, a) ? b : a);

const idOrNull = (value: string | null): string | null => (value !== null && GAP_ID_TEXT.test(value) ? value : null);

interface Draft {
  family: "question" | "tool" | "task_profile" | "knowledge_source";
  subject: string;
  space: GapSpace;
  person: string;
  source_kind: GapSourceKind;
  /** Settes for hendelser; avledede signaler får digesten av nyeste signal. */
  source_digest: string | undefined;
  task_id: string | null;
  session_id: string | null;
  question: string | null;
  question_ref: string | null;
  trigger: GapTrigger;
  impact: GapImpact;
  urgency: GapUrgency;
  sensitivity: GapSensitivity;
  signal_at_ms: number;
  signal_id: string;
}

export function detectGaps(facts: readonly GapFact[], context: DetectorContext): DetectionResult {
  const thresholds = context.thresholds ?? DEFAULT_THRESHOLDS;
  const skipped = Object.fromEntries(SKIP_REASONS.map((r) => [r, 0])) as Record<SkipReason, number>;
  const skip = (reason: SkipReason, n = 1): void => {
    skipped[reason] += n;
  };

  const spaceOf = (fact: GapFact): GapSpace | undefined => {
    if (fact.space === "health" || fact.space === "guest") {
      skip("restricted_space");
      return undefined;
    }
    if (!isGapSpace(fact.space)) {
      skip("unknown_space");
      return undefined;
    }
    return fact.space;
  };
  const personOf = (fact: GapFact): string | undefined => {
    const person = fact.person_id ?? context.default_person_id;
    if (GAP_ID_TEXT.test(person)) return person;
    skip("invalid");
    return undefined;
  };
  const withinWindow = (fact: GapFact, windowMs: number): boolean => {
    if (fact.at_ms >= context.now_ms - windowMs && fact.at_ms <= context.now_ms + thresholds.clock_skew_ms) return true;
    skip("outside_window");
    return false;
  };
  /** Sensitiviteten for et materiale sammensatt av området og kilden: `undefined` = hullet kan ikke lagres (begrenset eller ukjent). */
  const sensitivityFor = (space: GapSpace, source: DataSensitivity | undefined, unknown: SkipReason): GapSensitivity | undefined => {
    if (source === undefined) {
      skip(unknown);
      return undefined;
    }
    const level = strictest(context.spaceSensitivity(space), source);
    if (level === "SECRET_RESTRICTED") {
      skip("restricted_sensitivity");
      return undefined;
    }
    return level;
  };

  const drafts: Draft[] = [];
  const failures = new Map<string, Array<{ fact: GapFact; space: GapSpace; person: string; draft: Omit<Draft, "signal_id" | "signal_at_ms" | "task_id" | "session_id" | "source_digest"> }>>();
  const addFailure = (key: string, entry: { fact: GapFact; space: GapSpace; person: string; draft: Omit<Draft, "signal_id" | "signal_at_ms" | "task_id" | "session_id" | "source_digest"> }): void => {
    const list = failures.get(key);
    if (list === undefined) failures.set(key, [entry]);
    else list.push(entry);
  };

  for (const fact of facts) {
    if (!Number.isFinite(fact.at_ms) || !GAP_ID_TEXT.test(fact.signal_id)) {
      skip("invalid");
      continue;
    }
    if (fact.kind === "knowledge_needed") {
      if (fact.trust_level !== "trusted" && fact.trust_level !== "internal") {
        skip("untrusted");
        continue;
      }
      if (!withinWindow(fact, thresholds.event_window_ms)) continue;
      const space = spaceOf(fact);
      const person = space === undefined ? undefined : personOf(fact);
      if (space === undefined || person === undefined) continue;
      if (!REF_FORMAT.test(fact.question_ref)) {
        skip("invalid");
        continue;
      }
      if (containsSecret(fact.question_ref)) {
        skip("secret");
        continue;
      }
      const sensitivity = sensitivityFor(space, context.spaceSensitivity(space), "unknown_sensitivity");
      if (sensitivity === undefined) continue;
      drafts.push({
        family: "question",
        subject: digestOf(["question_ref", fact.question_ref]),
        space,
        person,
        source_kind: "knowledge_needed_event",
        source_digest: eventSourceDigest(fact.signal_id),
        task_id: idOrNull(fact.task_id),
        session_id: idOrNull(fact.session_id),
        question: EVENT_QUESTION[fact.trigger],
        question_ref: fact.question_ref,
        trigger: fact.trigger,
        impact: fact.impact,
        urgency: fact.urgency,
        sensitivity,
        signal_at_ms: fact.at_ms,
        signal_id: fact.signal_id
      });
      continue;
    }
    if (fact.kind === "tool_failure") {
      if (!withinWindow(fact, thresholds.tool_failure_window_ms)) continue;
      const space = spaceOf(fact);
      const person = space === undefined ? undefined : personOf(fact);
      if (space === undefined || person === undefined) continue;
      if (fact.tool_sensitivity === undefined) {
        skip("unknown_tool");
        continue;
      }
      if (!TOOL_NAME.test(fact.tool_id) || !TOOL_NAME.test(fact.action)) {
        skip("invalid");
        continue;
      }
      const sensitivity = sensitivityFor(space, fact.task_sensitivity === undefined ? undefined : strictest(fact.tool_sensitivity, fact.task_sensitivity), "unknown_sensitivity");
      if (sensitivity === undefined) continue;
      const subject = digestOf(["tool", fact.tool_id, fact.action]);
      addFailure(digestOf(["tool", space, person, subject]), {
        fact,
        space,
        person,
        draft: {
          family: "tool",
          subject,
          space,
          person,
          source_kind: "repeated_tool_failure",
          question: `Verktøyet «${fact.tool_id}» (${fact.action}) har feilet gjentatte ganger. Hvilken kunnskap mangler for å bruke det riktig?`,
          question_ref: null,
          trigger: "task_failure",
          impact: "medium",
          urgency: "soon",
          sensitivity
        }
      });
      continue;
    }
    if (fact.kind === "task_failure") {
      if (!withinWindow(fact, thresholds.task_failure_window_ms)) continue;
      const space = spaceOf(fact);
      const person = space === undefined ? undefined : personOf(fact);
      if (space === undefined || person === undefined) continue;
      const sensitivity = sensitivityFor(space, fact.task_sensitivity, "unknown_sensitivity");
      if (sensitivity === undefined) continue;
      const profile = fact.agent_profile !== null && PROFILE_NAME.test(fact.agent_profile) ? fact.agent_profile : null;
      const subject = digestOf(["task_profile", profile ?? ""]);
      addFailure(digestOf(["task", space, person, subject]), {
        fact,
        space,
        person,
        draft: {
          family: "task_profile",
          subject,
          space,
          person,
          source_kind: "repeated_task_failure",
          question: profile === null
            ? "Flere jobber har feilet gjentatte ganger. Hvilken kunnskap mangler?"
            : `Jobber med profilen «${profile}» har feilet gjentatte ganger. Hvilken kunnskap mangler?`,
          question_ref: null,
          trigger: "task_failure",
          impact: "medium",
          urgency: "soon",
          sensitivity
        }
      });
      continue;
    }
    // Kunnskapskilde. Ugyldiggjort må ha stått en stund; foreldet krever at siste synk faktisk er gammel nok.
    if (fact.at_ms > context.now_ms - (fact.state === "stale" ? thresholds.stale_after_ms : thresholds.invalidated_after_ms)) {
      skip("below_threshold");
      continue;
    }
    const space = spaceOf(fact);
    const person = space === undefined ? undefined : personOf(fact);
    if (space === undefined || person === undefined) continue;
    const sensitivity = sensitivityFor(space, context.spaceSensitivity(space), "unknown_sensitivity");
    if (sensitivity === undefined) continue;
    const subject = knowledgeSourceSubjectDigest(fact.source_type, fact.source_instance_id);
    const invalidated = fact.state === "invalidated";
    const kindLabel = SOURCE_TYPE_NAME.test(fact.source_type) ? ` av typen «${fact.source_type}»` : "";
    drafts.push({
      family: "knowledge_source",
      subject,
      space,
      person,
      source_kind: invalidated ? "knowledge_source_invalidated" : "knowledge_source_stale",
      source_digest: undefined,
      task_id: idOrNull(fact.task_id),
      session_id: idOrNull(fact.session_id),
      question: invalidated ? `Kunnskapskilden${kindLabel} er ugyldiggjort og må hentes på nytt.` : `Kunnskapskilden${kindLabel} er ikke oppdatert på lenge.`,
      question_ref: null,
      trigger: "capture_gap",
      impact: invalidated ? "medium" : "low",
      urgency: invalidated ? "soon" : "routine",
      sensitivity,
      signal_at_ms: fact.at_ms,
      signal_id: fact.signal_id
    });
  }

  // Gjentatt feil: terskelen telles på ULIKE signaler (samme utførelse eller jobb to ganger er én).
  for (const group of failures.values()) {
    const distinct = new Map(group.map((entry) => [entry.fact.signal_id, entry]));
    if (distinct.size < thresholds.failure_threshold) {
      skip("below_threshold");
      continue;
    }
    const latest = [...distinct.values()].sort((a, b) => b.fact.at_ms - a.fact.at_ms || (a.fact.signal_id < b.fact.signal_id ? -1 : 1))[0]!;
    drafts.push({
      ...latest.draft,
      source_digest: undefined,
      task_id: idOrNull(latest.fact.task_id),
      session_id: idOrNull(latest.fact.session_id),
      signal_at_ms: latest.fact.at_ms,
      signal_id: latest.fact.signal_id
    });
  }

  // Dedupe: samme person, område og gjenstand gir ÉN kandidat. En ugyldiggjort kunnskapskilde vinner over en foreldet; ellers bærer det eldste signalet. Virkning og hastegrad er den høyeste.
  const precedence = (draft: Draft): number => (draft.source_kind === "knowledge_source_invalidated" ? 0 : 1);
  drafts.sort((a, b) => precedence(a) - precedence(b) || a.signal_at_ms - b.signal_at_ms || (a.signal_id < b.signal_id ? -1 : a.signal_id > b.signal_id ? 1 : 0));
  const byKey = new Map<string, Draft>();
  for (const draft of drafts) {
    const key = digestOf([draft.family, draft.space, draft.person, draft.subject]);
    const known = byKey.get(key);
    if (known === undefined) {
      byKey.set(key, { ...draft });
      continue;
    }
    skip("duplicate");
    known.impact = higher(GAP_IMPACTS, known.impact, draft.impact);
    known.urgency = higher(GAP_URGENCIES, known.urgency, draft.urgency);
  }

  const candidates: GapCandidate[] = [];
  for (const [key, draft] of byKey) {
    const sourceDigest = draft.source_digest ?? digestOf([draft.source_kind, key, draft.source_kind === "knowledge_source_invalidated" || draft.source_kind === "knowledge_source_stale" ? draft.signal_at_ms : draft.signal_id]);
    if (containsSecret(draft.question ?? "")) {
      skip("secret");
      continue;
    }
    const session = draft.session_id ?? (draft.task_id === null ? context.run_session_id : null);
    candidates.push({
      gap_id: `gap_${digestOf([key, sourceDigest]).slice(0, 32)}`,
      memory_space_id: draft.space,
      person_id: draft.person,
      source_kind: draft.source_kind,
      source_digest: sourceDigest,
      subject_digest: draft.subject,
      dedupe_key: key,
      task_id: draft.task_id,
      session_id: session,
      question: draft.question,
      question_ref: draft.question_ref,
      trigger_kind: draft.trigger,
      impact: draft.impact,
      urgency: draft.urgency,
      scope: scopeOfSpace(draft.space),
      sensitivity: draft.sensitivity,
      signal_at_ms: Math.max(0, Math.trunc(draft.signal_at_ms))
    });
  }
  return { candidates, skipped };
}
