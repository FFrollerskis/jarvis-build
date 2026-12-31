/**
 * WP-DX3a (HF6 DX-3): kontrakten for diagnoseindeksen - signaturversjon, de typede trekkene (lukkede nøkler), hendelseskantenes vokabular og id-/referanseformatene.
 * Ren kontrakt: ingen hashing, ingen database (utledning og signatur ligger i `modules/diagnostics`). Listene speiler CHECK-begrensningene i migrasjon 251 (en test holder dem i takt).
 */
import { z } from "zod";
import { isErrorCode } from "./error-codes.ts";

/** Økes når uttrekkstabellen eller signaturkodingen endres: en ny versjon gir nye avtrykk og nye treffrader, aldri omskriving av gamle. */
export const FAULT_SIGNATURE_VERSION = 1 as const;

/** Hendelseskildene (samme liste som `incidents.source_kind`). */
export const DIAGNOSTIC_SOURCE_KINDS = ["manual", "watchdog", "scheduler", "deployment", "sentry", "slo", "provider", "infra_execution"] as const;
export type DiagnosticSourceKind = (typeof DIAGNOSTIC_SOURCE_KINDS)[number];

export const FAILURE_CLASSES = ["scheduler_job", "health_check", "slo_breach", "deployment_failed", "application_error", "infra_failed", "infra_partial", "infra_unknown"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** `insufficient_features` = for få deterministiske trekk: det finnes INTET avtrykk (aldri et svakt avtrykk som slår sammen ulike feil). */
export const FINGERPRINT_OUTCOMES = ["matched", "insufficient_features"] as const;
export type FingerprintOutcome = (typeof FINGERPRINT_OUTCOMES)[number];

/** De sju kantslagene. `causal_parent`/`triggered_by` utledes ikke ennå (krever årsaks-id-er fra hendelsestransporten). */
export const INCIDENT_EDGE_KINDS = ["causal_parent", "triggered_by", "retry_of", "deployed_after", "depends_on", "repaired_by", "recurred_as"] as const;
export type IncidentEdgeKind = (typeof INCIDENT_EDGE_KINDS)[number];

export const EDGE_TARGET_KINDS = ["incident", "deployment", "infra_execution", "repair_task", "fingerprint", "component"] as const;
export type EdgeTargetKind = (typeof EDGE_TARGET_KINDS)[number];

export const EDGE_BASES = ["fk_reference", "time_window_correlation", "same_fingerprint", "same_dependency"] as const;
export type EdgeBasis = (typeof EDGE_BASES)[number];

/** En kant er aldri VERIFIED (ingen ny vei til VERIFIED i diagnoseindeksen; en korrelasjon er høyst PROVISIONAL). */
export const EDGE_TRUTHS = ["UNVERIFIED", "PROVISIONAL"] as const;
export type EdgeTruth = (typeof EDGE_TRUTHS)[number];

export const FINGERPRINT_ID_FORMAT = /^flt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SIGNATURE_HASH_FORMAT = /^[0-9a-f]{64}$/;

/** Ingen referanse får inneholde en alfanumerisk kjede på 25+ tegn (hemmelighets-/tokenform; samme kjøreregel som i migrasjon 164). */
const LONG_RUN = /[A-Za-z0-9]{25,}/;
export function isSafeRef(value: string, format: RegExp): boolean {
  return format.test(value) && !LONG_RUN.test(value);
}

export const SUBJECT_REF_FORMAT = /^[A-Za-z0-9._:/@#+-]{1,200}$/;
export const COMPONENT_REF_FORMAT = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/;
export const DEPENDENCY_FORMAT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
export const EDGE_REF_FORMAT = /^(?=.{1,200}$)[A-Za-z0-9][A-Za-z0-9_.:@/#+-]*$/;
/** Verdiene i kontekstfeltene (ikke del av signaturen). */
export const FEATURE_TOKEN_FORMAT = /^[A-Za-z0-9_.:@/+-]{1,100}$/;

const token = z.string().refine((v) => isSafeRef(v, FEATURE_TOKEN_FORMAT), "ugyldig kontekstverdi");

/** Kontekst som lagres, men ALDRI inngår i signaturen (versjon/bygg ville gitt nytt avtrykk ved hver utrulling). */
export const FaultFeatureContextSchema = z
  .object({ tool_id: token.optional(), action: token.optional(), outcome: token.optional(), build_ref: token.optional(), deploy_source: token.optional(), provider: token.optional() })
  .strict();
export type FaultFeatureContext = z.infer<typeof FaultFeatureContextSchema>;

export const FaultFeaturesSchema = z
  .object({
    source_kind: z.enum(DIAGNOSTIC_SOURCE_KINDS),
    subject_ref: z.string().refine((v) => isSafeRef(v, SUBJECT_REF_FORMAT), "ugyldig subjektreferanse"),
    failure_class: z.enum(FAILURE_CLASSES),
    component_id: z.string().refine((v) => isSafeRef(v, COMPONENT_REF_FORMAT), "ugyldig komponent-id"),
    error_code: z.string().refine((v) => isErrorCode(v), "ukjent feilkode").nullable(),
    dependency: z.string().refine((v) => isSafeRef(v, DEPENDENCY_FORMAT), "ugyldig avhengighet").nullable(),
    context: FaultFeatureContextSchema
  })
  .strict();
export type FaultFeatures = z.infer<typeof FaultFeaturesSchema>;
