// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { CI_IMPACT_LEVELS, CI_KNOWLEDGE_TRIGGERS, CI_URGENCY_LEVELS, type DataSensitivity } from "@jarvis/contracts";
import type { withTenantTransaction } from "@jarvis/core";
import { z } from "zod";

/**
 * WP-JX7a (HF5 JX-7a): de lukkede typene for kunnskapshull. Et kunnskapshull er en NOTERING om at Jarvis mangler kunnskap: det gir aldri autoritet, utfører aldri noe og starter verken forskning, nettkall eller modellkall.
 * Alt som lagres er lukkede koder, digester, referanser og en mal-generert setning (aldri tekst fra en hendelse, en jobb, et verktøyresultat eller en kunnskapskilde).
 */
export type GapPool = Parameters<typeof withTenantTransaction>[0];
export type GapClient = Parameters<Parameters<typeof withTenantTransaction>[2]>[0];

/** Minneområdene et hull kan ligge i. Helse og gjesterom finnes bevisst ikke: signaler derfra behandles aldri. */
export const GAP_SPACES = Object.freeze(["personal", "business", "project", "home", "shared"] as const);
export type GapSpace = (typeof GAP_SPACES)[number];

export const isGapSpace = (value: unknown): value is GapSpace => typeof value === "string" && (GAP_SPACES as readonly string[]).includes(value);

/** Signalslagene (kilden til hullet). Utsatte signaler (gjentatte spørsmål, kommende møter, mål, nye produkter, metrikk-tillit) finnes bevisst ikke. */
export const GAP_SOURCE_KINDS = Object.freeze(["knowledge_needed_event", "repeated_tool_failure", "repeated_task_failure", "knowledge_source_invalidated", "knowledge_source_stale"] as const);
export type GapSourceKind = (typeof GAP_SOURCE_KINDS)[number];

/** HF6s ordforråd for `KnowledgeNeeded` (utløser, virkning, hastegrad): samme lukkede verdier, ingen egen parallell liste. */
export const GAP_TRIGGERS = CI_KNOWLEDGE_TRIGGERS;
export type GapTrigger = (typeof GAP_TRIGGERS)[number];
export const GAP_IMPACTS = CI_IMPACT_LEVELS;
export type GapImpact = (typeof GAP_IMPACTS)[number];
export const GAP_URGENCIES = CI_URGENCY_LEVELS;
export type GapUrgency = (typeof GAP_URGENCIES)[number];

/** Hvor bredt et svar på hullet tenkes brukt (en ren ruteopplysning til Expert Router, aldri en rettighet). Det smaleste (`private`) er standard; kun virksomhetsrommene gir `company`. */
export const GAP_SCOPES = Object.freeze(["private", "company"] as const);
export type GapScope = (typeof GAP_SCOPES)[number];

export const GAP_STATUSES = Object.freeze(["open", "routed", "dismissed", "expired"] as const);
export type GapStatus = (typeof GAP_STATUSES)[number];

/** `SECRET_RESTRICTED` kan ikke lagres: begrenset materiale utelates helt, det lagres aldri med en merkelapp. */
export const GAP_SENSITIVITIES = Object.freeze(["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL"] as const);
export type GapSensitivity = (typeof GAP_SENSITIVITIES)[number];

export const QUESTION_MAX_LENGTH = 500;

/** Ingen kontrolltegn eller mellomrom, 1-200 tegn: samme regel som migrasjonen (`^[^[:space:][:cntrl:]]{1,200}$`). */
export const GAP_ID_TEXT = /^[^\s\p{Cc}]{1,200}$/u;
export const DIGEST_FORMAT = /^[0-9a-f]{64}$/;
export const GAP_ID_FORMAT = /^gap_[0-9a-f]{32}$/;
/** Opak ref (samme alfabet som HF6 `RefSchema`; lengden og de øvrige reglene håndheves der). */
export const REF_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

const idText = z.string().regex(GAP_ID_TEXT);

/** En hullkandidat slik detektoren leverer den og lageret krever den (lukket: ukjente felt avvises). */
export const GapCandidateSchema = z
  .object({
    gap_id: z.string().regex(GAP_ID_FORMAT),
    memory_space_id: z.enum(GAP_SPACES),
    person_id: idText,
    source_kind: z.enum(GAP_SOURCE_KINDS),
    source_digest: z.string().regex(DIGEST_FORMAT),
    subject_digest: z.string().regex(DIGEST_FORMAT),
    dedupe_key: z.string().regex(DIGEST_FORMAT),
    task_id: idText.nullable(),
    session_id: idText.nullable(),
    question: z.string().min(1).max(QUESTION_MAX_LENGTH).nullable(),
    question_ref: z.string().regex(REF_FORMAT).nullable(),
    trigger_kind: z.enum(GAP_TRIGGERS),
    impact: z.enum(GAP_IMPACTS),
    urgency: z.enum(GAP_URGENCIES),
    scope: z.enum(GAP_SCOPES),
    sensitivity: z.enum(GAP_SENSITIVITIES),
    /** Når det underliggende signalet skjedde (ms). Ankeret slettegrensene måles mot. */
    signal_at_ms: z.number().int().nonnegative()
  })
  .strict()
  .refine((c) => c.task_id !== null || c.session_id !== null, { message: "task_or_session_required" })
  .refine((c) => c.source_kind !== "knowledge_needed_event" || c.question_ref !== null, { message: "question_ref_required" });
export type GapCandidate = z.infer<typeof GapCandidateSchema>;

/** Et lagret hull slik eieren ser det. Digestene (kilde, gjenstand, dedupe) er interne og vises aldri. */
export interface GapRecord {
  readonly gap_id: string;
  readonly memory_space_id: GapSpace;
  readonly person_id: string;
  readonly source_kind: GapSourceKind;
  readonly trigger_kind: GapTrigger;
  readonly impact: GapImpact;
  readonly urgency: GapUrgency;
  readonly scope: GapScope;
  readonly sensitivity: GapSensitivity;
  readonly status: GapStatus;
  readonly question: string | null;
  readonly question_ref: string | null;
  readonly ex_ref: string | null;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly signal_at: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly expires_at: string;
}

/** Sensitivitetsnivåene i stigende rekkefølge (samme rekkefølge som modellgatewayen). Brukes kun til å velge det strengeste. */
export const SENSITIVITY_RANK: Readonly<Record<DataSensitivity, number>> = Object.freeze({ PUBLIC_OR_LOW_SENSITIVITY: 0, PRIVATE: 1, BUSINESS_CONFIDENTIAL: 2, SECRET_RESTRICTED: 3 });
