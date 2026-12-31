import { createHash } from "node:crypto";
import {
  DEPENDENCY_FORMAT, FAULT_SIGNATURE_VERSION, FEATURE_TOKEN_FORMAT, FaultFeaturesSchema, isErrorCode, isSafeRef,
  type DiagnosticSourceKind, type FailureClass, type FaultFeatureContext, type FaultFeatures
} from "@jarvis/contracts";
import { subjectOf, type IncidentProducerName } from "@jarvis/incidents";

/**
 * WP-DX3a (HF6 DX-3): deterministisk feilfingeravtrykk fra PERSISTERTE rader. Ren funksjon: ingen database, ingen klokke, ingen modell.
 *
 * Signaturen bygger KUN på stabile trekk (kilde, subjekt, feilklasse, komponent, feilkode, avhengighet). Flyktige felt (korrelasjons-id, tidspunkter, tellere, bevis-id-er, sammendrag),
 * kjørings-id-er og versjon/bygg inngår aldri. For få deterministiske trekk gir INTET avtrykk - aldri et svakt avtrykk som slår sammen ulike feil.
 */

/** Utsnittet av en hendelse avtrykket utledes fra. Tittel og bevis-sammendrag er bevisst IKKE med. */
export interface IncidentSnapshot {
  source_kind: string;
  dedupe_key: string | null;
  evidence: ReadonlyArray<{ source_type: string; source_ref: string | null }>;
  /** Utrullingsraden et `deployment`-bevis peker til (kun kontekst). */
  deployment: { commit_sha: string; source: string } | null;
  /** Den journalførte eksekusjonen for `infra_execution` (emnet i hendelsen er kjørings-id-en, som er flyktig). `target` er journalens mål-streng og forlater aldri `deriveFaultFeatures` i klartekst. */
  execution: { tool_id: string; action: string; verification_outcome: string; provider: string | null; target: string } | null;
  /** Feilkoden en kilderad bærer; ingen produsent stempler en i dag. */
  error_code: string | null;
}

export type InsufficientReason = "unsupported_source" | "no_subject" | "unsafe_subject" | "missing_evidence" | "missing_source_row" | "no_failure" | "invalid_features";

export type Derivation =
  | { outcome: "matched"; features: FaultFeatures; signature: string }
  | { outcome: "insufficient_features"; reason: InsufficientReason };

/** Navn av jobber, sjekker, SLO-er og tilkoblinger. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const REPO_AT_REF = /^(?=.{3,200}$)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[A-Za-z0-9_.#+-]+(?:\/[A-Za-z0-9_.#+-]+)*$/;
const SENTRY_ISSUE = /^issue-[0-9]{1,20}$/;
/** Del av det sammensatte infra-subjektet (uten `:`, så sammensetningen er entydig). */
const PART = /^[A-Za-z0-9_.-]{1,64}$/;

interface SourceRule {
  /** Komponent-id i programindeksen (en test krever at den finnes). */
  component_id: string;
  /** Bevisets kildetype som MÅ finnes (produsentens eget bevis). */
  evidence_type: string;
  failure_class: FailureClass | null;
  subject: RegExp | null;
}

/** LUKKET uttrekkstabell pr. kilde (se hver produsent i `modules/incidents/src/producers`). `manual` har ingen. */
export const SOURCE_RULES: Readonly<Record<Exclude<DiagnosticSourceKind, "manual">, SourceRule>> = Object.freeze({
  scheduler: { component_id: "core.api", evidence_type: "scheduler_job", failure_class: "scheduler_job", subject: NAME },
  watchdog: { component_id: "core.watchdog", evidence_type: "health_check", failure_class: "health_check", subject: NAME },
  slo: { component_id: "ev.self-model", evidence_type: "slo_breach", failure_class: "slo_breach", subject: NAME },
  provider: { component_id: "core.connector-registry", evidence_type: "health_check", failure_class: "health_check", subject: NAME },
  deployment: { component_id: "ua.incidents", evidence_type: "deployment", failure_class: "deployment_failed", subject: REPO_AT_REF },
  sentry: { component_id: "ua.incidents", evidence_type: "application_error", failure_class: "application_error", subject: SENTRY_ISSUE },
  // Subjekt og feilklasse bygges fra eksekusjonsraden, aldri fra kjørings-id-en.
  infra_execution: { component_id: "ua.incidents", evidence_type: "infra_execution", failure_class: null, subject: null }
});

const INFRA_CLASSES: Readonly<Record<string, FailureClass>> = Object.freeze({ FAILED: "infra_failed", PARTIAL: "infra_partial", UNKNOWN: "infra_unknown" });

/** En Postgres-økt navngis `postgres:<db>:backend:<pid>@<starttid>`: pid og starttid er nye for hver økt, så samme slags svikt på samme database er samme mål. */
const BACKEND_SESSION = /^(postgres:.*?:backend):[^@]*@.*$/s;

export const normalizeTarget = (target: string): string => target.trim().replace(BACKEND_SESSION, "$1");

/** Målet inngår KUN som forkortet sha256 (16 heks-tegn): navnet på containeren, sonen eller tabellen lagres ikke, men ulike mål gir ulike avtrykk. */
const targetDigest = (target: string): string => createHash("sha256").update(target, "utf8").digest("hex").slice(0, 16);

const insufficient = (reason: InsufficientReason): Derivation => ({ outcome: "insufficient_features", reason });

const safeToken = (value: string | null | undefined, format: RegExp): string | null => (typeof value === "string" && isSafeRef(value, format) ? value : null);

function context(entries: ReadonlyArray<readonly [keyof FaultFeatureContext, string | null | undefined]>): FaultFeatureContext {
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    const safe = safeToken(value, FEATURE_TOKEN_FORMAT);
    if (safe !== null) out[key] = safe;
  }
  return out;
}

export function deriveFaultFeatures(snapshot: IncidentSnapshot): Derivation {
  if (!Object.hasOwn(SOURCE_RULES, snapshot.source_kind)) return insufficient("unsupported_source");
  const kind = snapshot.source_kind as Exclude<DiagnosticSourceKind, "manual">;
  const rule = SOURCE_RULES[kind];
  const dedupeSubject = subjectOf(kind as IncidentProducerName, snapshot.dedupe_key);
  if (dedupeSubject === null || dedupeSubject === "") return insufficient("no_subject");
  if (!snapshot.evidence.some((e) => e.source_type === rule.evidence_type)) return insufficient("missing_evidence");

  let subject_ref: string;
  let failure_class: FailureClass;
  let dependency: string | null = null;
  let extra: FaultFeatureContext = {};

  if (kind === "infra_execution") {
    const execution = snapshot.execution;
    if (execution === null) return insufficient("missing_source_row");
    const failed = Object.hasOwn(INFRA_CLASSES, execution.verification_outcome) ? INFRA_CLASSES[execution.verification_outcome] : undefined;
    if (failed === undefined) return insufficient("no_failure");
    if (![execution.tool_id, execution.action].every((part) => isSafeRef(part, PART))) return insufficient("unsafe_subject");
    const target = normalizeTarget(execution.target);
    if (target === "") return insufficient("no_subject");
    subject_ref = `${execution.tool_id}:${execution.action}:${execution.verification_outcome}:${targetDigest(target)}`;
    failure_class = failed;
    dependency = safeToken(execution.provider, DEPENDENCY_FORMAT);
    extra = context([["tool_id", execution.tool_id], ["action", execution.action], ["outcome", execution.verification_outcome], ["provider", execution.provider]]);
  } else {
    if (rule.subject === null || rule.failure_class === null || !isSafeRef(dedupeSubject, rule.subject)) return insufficient("unsafe_subject");
    subject_ref = dedupeSubject;
    failure_class = rule.failure_class;
    if (kind === "provider") dependency = safeToken(dedupeSubject, DEPENDENCY_FORMAT);
    if (kind === "deployment" && snapshot.deployment !== null) {
      extra = context([["build_ref", snapshot.deployment.commit_sha.slice(0, 12)], ["deploy_source", snapshot.deployment.source]]);
    }
  }

  const error_code = snapshot.error_code !== null && isErrorCode(snapshot.error_code) ? snapshot.error_code : null;
  const parsed = FaultFeaturesSchema.safeParse({ source_kind: kind, subject_ref, failure_class, component_id: rule.component_id, error_code, dependency, context: extra });
  if (!parsed.success) return insufficient("invalid_features");
  return { outcome: "matched", features: parsed.data, signature: computeSignature(parsed.data) };
}

/**
 * Kanonisk, lengdeprefikset koding: `navn:lengde:verdi` pr. felt i FAST rekkefølge (null = lengde -1), så to ulike trekksett aldri kan gi samme streng.
 * Kontekstfeltene (`context`) er med vilje utelatt.
 */
export function signatureInput(features: FaultFeatures, version: number = FAULT_SIGNATURE_VERSION): string {
  const fields: ReadonlyArray<readonly [string, string | null]> = [
    ["source_kind", features.source_kind],
    ["subject_ref", features.subject_ref],
    ["failure_class", features.failure_class],
    ["component_id", features.component_id],
    ["error_code", features.error_code],
    ["dependency", features.dependency]
  ];
  const body = fields.map(([name, value]) => (value === null ? `${name}:-1:\n` : `${name}:${Buffer.byteLength(value, "utf8")}:${value}\n`)).join("");
  return `jarvis.fault-signature\nversion:${version}\n${body}`;
}

export function computeSignature(features: FaultFeatures, version: number = FAULT_SIGNATURE_VERSION): string {
  return createHash("sha256").update(signatureInput(features, version), "utf8").digest("hex");
}
