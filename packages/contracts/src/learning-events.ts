import { z } from "zod";
import { CORRELATION_COMPONENT_ID_FORMAT } from "./correlation.ts";
import { ERROR_CODE_FORMAT } from "./error-codes.ts";
import { isStorableText } from "./event-types.ts";
import { MemorySpaceSchema } from "./identity.ts";

/**
 * WP-CI0 (HF6 CI-0, H6-CI27/CI28, D-CI-01/02/19/20): KONSUMENT-MINIMUM-KONTRAKTENE for læringslaget. Hva HF6 MÅ kunne lese fra strømmene i hendelseskatalogen (Appendiks B, 20 navn), skrevet av den som leser, ikke av produsentene.
 * Produsentpakkene (DX1, EV18, JX3a, EX, MC, DX3 ...) skriver sin egen produsentkontrakt og en konformitetstest mot minimumet; den som flettes SIST legger testen (DX1s to typer er testet i `wpci0-conformance.test.ts`).
 * DORMANT: rene Zod-skjemaer, ingen I/O, ingen kjøretidskobling, ingen importør i `apps/*`. Importerer aldri `src/program/*` (BUILT_UNWIRED-vakten).
 *
 * KONSUMENTVISNINGEN er det HF6 faktisk behandler, uansett om hendelsen kom som en EventEnvelope v2 eller ble utledet fra en kildetabell (passiv projeksjon): felles felt (`event_type`, `schema_version`, `scope`, `payload_ref`, `occurred_at`,
 * `dedupe_key`) pluss hendelsens egne minimumsfelt. `.passthrough()` på de MOTTATTE typene betyr at en produsent kan sende mer enn minimumet uten å bryte det; `parseCiEvent` leverer likevel KUN minimumsfeltene videre (ekstra felt blir
 * aldri med), og rapporterer bare NAVNENE på de ekstra feltene. De PRODUSERTE typene (HF6 eier dem) er `.strict()`.
 *
 * INGEN FELT KAN BÆRE RÅ INNHOLD: hvert blad er en ref (`RefSchema`), en kode (`CodeSchema`), en enum, et begrenset tall (endelige grenser), ISO-tid eller en semver. Det finnes ingen ubegrenset streng, ingen fritekst og ingen
 * rå nyttelast; `wpci0-events.test.ts` går gjennom hvert skjema strukturelt (`wpci0-schema-walk.ts`, selvtestet i `wpci0-schema-walk.test.ts`) og feller en ubegrenset streng, en streng som godtar fritekst eller skjulte tegn (også `LabelSchema`, som er forbudt som blad),
 * et tall uten endelige grenser eller en ubegrenset liste. Aktøren, scope, sporing og merking (oppgave, økt, avsender og tillitsnivå, L7) utledes av KONVOLUTTEN (aldri av nyttelasten).
 *
 * ÆRLIG GRENSE: kontrakten begrenser FORM (alfabet, lengde, ingen URL/e-post/telefon). Et token som tilfeldigvis består ID-alfabetet er form-gyldig; hemmelighetsdeteksjonen er `scanStructuredForSecrets` (SEC2) i skrivestien og er
 * den ENE kilden (ingen egen skanner her). `OperationalGateChanged` har sin egen kontraktfil (`program/gate-events.ts`): katalogen peker kun dit.
 */

// ------------------------------------------------------------------ byggeklosser (K3)

export const CI_EVENT_SCHEMA_VERSION = "1.0.0" as const;

/** ID-alfabetet (`[A-Za-z0-9._:-]`), maks 120, første tegn bokstav/siffer. */
export const CI_REF_MAX_LENGTH = 120;
export const CI_REF_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
/** Samme semver-format som programindeksen og hendelsestype-registeret (bevisst kopi; `wpci0-building-blocks.test.ts` sjekker at mønsteret er identisk). */
export const CI_SEMVER_FORMAT = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
export const CI_CODE_FORMAT = /^[a-z][a-z0-9_]{0,63}$/;
/** Tenant-ID: nøyaktig korrelasjonskontraktens ID-alfabet (maks 128), uten telefon-/tallregelen: en tenant-ID er serveravledet (EventEnvelope v2 har samme format), ikke et brukerfelt. */
const TENANT_ID_FORMAT = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** URL-skjema (og `www.`) rett først i en ref: `https:eksempel.invalid` består alfabetet, men er en URL. */
const URL_SCHEME_PREFIX = /^(?:https?|ftps?|sftp|ssh|file|mailto|tel|sms|data|javascript|wss?|git)(?::)|^www\./i;
const ACTOR_REF_FORMAT = /^(?:user|service|device):[A-Za-z0-9._-]{1,128}$/;
const TASK_FAMILY_LABEL_FORMAT = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

/**
 * Prefiks (`kind:`) som sier at refen bærer en personlig identifikator: `id:01019912345`, `card:4111...`, `name:...`, `email:...` (fiks-runde 1, I1: reviewen viste at disse bestod formkravet). BEST-EFFORT på FORM og ingen innholdsgaranti: en produsent kan bruke et annet prefiks,
 * og tall med et vanlig prefiks (`task:12345678`) er bevisst lov. DX1s ref-slag (`EVENT_REF_KINDS`) er ingen av disse (pinnet i konformitetstesten).
 */
const PERSONAL_KIND_PREFIX = /^(?:id|card|ssn|nin|fnr|pnr|iban|passport|phone|mobile|email|mail|name):/i;

export type RefProblem = "not_a_string" | "length" | "alphabet" | "url_scheme" | "personal_prefix" | "numeric_only";

/** Hvorfor en verdi ikke er en gyldig ref (null = gyldig). Ren, kaster aldri, gjengir aldri verdien. */
export function refProblem(value: unknown): RefProblem | null {
  if (typeof value !== "string") return "not_a_string";
  if (value.length === 0 || value.length > CI_REF_MAX_LENGTH) return "length";
  if (!CI_REF_FORMAT.test(value)) return "alphabet";
  if (URL_SCHEME_PREFIX.test(value)) return "url_scheme";
  if (PERSONAL_KIND_PREFIX.test(value)) return "personal_prefix";
  // Rene tall uten en eneste bokstav kan være et telefonnummer (eller en dato/IP): en ref har alltid et prefiks (`task:123`). En UUID er unntatt.
  if (!/[A-Za-z]/.test(value) && (value.match(/[0-9]/g)?.length ?? 0) >= 7 && !UUID_FORMAT.test(value)) return "numeric_only";
  return null;
}

/** Opak ref (en PEKER til den autoritative kilden, aldri innhold): ID-alfabetet, maks 120, aldri URL/e-post/telefon/fritekst. */
export const RefSchema = z
  .string()
  .max(CI_REF_MAX_LENGTH)
  .regex(CI_REF_FORMAT)
  .superRefine((value, ctx) => {
    const problem = refProblem(value);
    if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
  });
export type Ref = z.infer<typeof RefSchema>;

/** `{kind, id}` (DX1s scoped ref) til en normalisert opak ref `kind:id`; null hvis noe ikke er en gyldig ref. */
export function refFromScopedRef(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("id")) return null;
  const { kind, id } = value as { kind: unknown; id: unknown };
  if (typeof kind !== "string" || typeof id !== "string") return null;
  const joined = `${kind}:${id}`;
  return refProblem(joined) === null ? joined : null;
}

export const CI_LABEL_MAX_LENGTH = 120;
/**
 * Kontroll- og formattegn en etikett aldri kan bære: C0, DEL, C1, myk bindestrek (U+00AD), usynlig sammenføyer og fyllertegn (U+034F, U+061C, U+115F-1160, U+17B4-17B5, U+3164, U+FFA0), mongolske variasjonsvelgere (U+180B-180F), null-bredde/retning (U+200B-200F),
 * linje-/avsnittsskille og retningstegn (U+2028-202E), skjulte operatorer og isolater (U+2060-206F), det blanke braille-tegnet (U+2800), variasjonsvelgere (U+FE00-FE0F og U+E0100-E01EF), BOM, interlinjære tegn og tag-tegn (U+E0000-E007F, kjent som usynlig tekst-injeksjon). Bygd av kodepunkter ved kjøring
 * (aldri escape-sekvenser i kilden). Fiks-runde 1 (L2): myk bindestrek, fyllertegn, variasjonsvelgere og tag-tegn kom til etter at reviewen viste at de besto den første versjonen.
 */
const FORBIDDEN_LABEL_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef]
];
const FORBIDDEN_LABEL_CLASS = FORBIDDEN_LABEL_RANGES.map(([from, to]) => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`).join("");
const LABEL_CONTROL_CHAR = new RegExp(`[${FORBIDDEN_LABEL_CLASS}]`, "u");
/** Hele etiketten: 1-120 kodepunkter uten kontroll-/formattegn. */
export const CI_LABEL_FORMAT = new RegExp(`^[^${FORBIDDEN_LABEL_CLASS}]{1,${CI_LABEL_MAX_LENGTH}}$`, "u");

export type LabelProblem = "not_a_string" | "length" | "control_or_format_char" | "invalid_unicode" | "email_shape" | "url_shape" | "long_digit_run";

/** Hvorfor en verdi ikke er en gyldig kort etikett (null = gyldig). */
export function labelProblem(value: unknown): LabelProblem | null {
  if (typeof value !== "string") return "not_a_string";
  if (value.length === 0 || value.length > CI_LABEL_MAX_LENGTH) return "length";
  if (LABEL_CONTROL_CHAR.test(value)) return "control_or_format_char";
  if (!isStorableText(value)) return "invalid_unicode";
  // Formkontrollene går på den NFKC-foldede formen: fullbredde-@, -sifre, -bokstaver og -skilletegn (U+FF20, U+FF10-FF19, ...) ser ut som og leses som e-post, URL og telefonnummer, men består en ren ASCII-sjekk.
  const folded = value.normalize("NFKC");
  if (folded.includes("@")) return "email_shape";
  if (/[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(folded) || /\bwww\./i.test(folded)) return "url_shape";
  // Sju eller flere sifre (alle skrifters desimalsifre), evt. med enkeltstående mellomrom/punktum/bindestrek imellom: ligner et telefonnummer.
  if (/(?:\p{Nd}[\s.-]?){7,}/u.test(folded)) return "long_digit_run";
  return null;
}

/**
 * Kort, lesbar etikett (maks 120, uten kontrolltegn, uten URL/e-post/telefonform). En byggekloss som INGEN hendelse bruker: den er 120 tegn FRITEKST, og strukturvakten (`wpci0-schema-walk.ts`) forbyr den som blad i hendelsesskjemaer (fiks-runde 1, L2).
 * Den kan brukes der en menneskelesbar tittel er nødvendig utenfor hendelsene (for eksempel akseptansekartets tekster); alt i en hendelse er refs, koder og enum.
 */
export const LabelSchema = z
  .string()
  .min(1)
  .max(CI_LABEL_MAX_LENGTH)
  .regex(CI_LABEL_FORMAT)
  .superRefine((value, ctx) => {
    const problem = labelProblem(value);
    if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
  });
export type Label = z.infer<typeof LabelSchema>;

/** Kode i snake_case (maks 64): en åpen, men form-låst kode som produsenten eier (`below_threshold`, `p95_latency_ms`). */
export const CodeSchema = z.string().max(64).regex(CI_CODE_FORMAT);

export const SemverSchema = z.string().max(20).regex(CI_SEMVER_FORMAT);

const EARLIEST_INSTANT_MS = Date.parse("0001-01-01T00:00:00Z");
/** ISO-8601 i UTC (`Z`); tidligst år 0001 (Postgres kjenner ikke år 0000). */
export const IsoTimeSchema = z
  .string()
  .max(40)
  .datetime()
  .refine((value) => Date.parse(value) >= EARLIEST_INSTANT_MS, { message: "instant_out_of_range" });

export const CI_OUTCOME_STATES = Object.freeze(["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN", "ABORTED"] as const);
export type OutcomeState = (typeof CI_OUTCOME_STATES)[number];
/** UNKNOWN er et førsteklasses svar (aldri gjetting); ABORTED er et EGET utfall som rapporteres separat fra FAILED og UNKNOWN. */
export const OutcomeStateSchema = z.enum(CI_OUTCOME_STATES);

export const CI_RISK_CLASSES = Object.freeze(["A", "B", "C", "D"] as const);
export type RiskClass = (typeof CI_RISK_CLASSES)[number];
export const RiskClassSchema = z.enum(CI_RISK_CLASSES);

/** org ≡ tenant; space = `memory_space_id` (EB-2). Scope kommer ALLTID fra konvolutten, aldri fra nyttelasten. Strengt: ingen person, navn eller andre felt. */
export const ScopeRefSchema = z
  .object({
    tenant_id: z.string().max(128).regex(TENANT_ID_FORMAT),
    memory_space_id: MemorySpaceSchema.optional()
  })
  .strict();
export type ScopeRef = z.infer<typeof ScopeRefSchema>;

const ComponentIdSchema = z.string().max(64).regex(CORRELATION_COMPONENT_ID_FORMAT);
const ErrorCodeShapeSchema = z.string().max(80).regex(ERROR_CODE_FORMAT);
const ActorRefSchema = z.string().max(140).regex(ACTOR_REF_FORMAT);
/** Oppgavefamilie slik en produsent sender den (en åpen, ID-trygg etikett); HF6 normaliserer den til den lukkede listen eller `UNKNOWN` (`task-family.ts`). */
const TaskFamilyLabelSchema = z.string().max(64).regex(TASK_FAMILY_LABEL_FORMAT);
const ConfidenceSchema = z.number().min(0).max(1);

// ------------------------------------------------------------------ lukkede ordforråd (hvert ordforråd har en kilde: migrasjon, plan eller DX1-kontrakt; se paritetstestene)

/** Signalmotorens trinn (CHECK-listen i migrasjon 139 `situation_signal_log.stage_after`). */
export const CI_SITUATION_STAGES = Object.freeze(["ignore", "remember", "inform", "suggest", "act", "act_notify", "escalate"] as const);
/** Hendelsesdomenets alvorsgrader (CHECK-listen i migrasjon 036 `incidents.severity`). */
export const CI_INCIDENT_SEVERITIES = Object.freeze(["low", "normal", "high", "critical"] as const);
/** Korrigeringsomfang: ALDRI `global` (deling på tvers av tenants er standard avslag). Samme liste som DX1s `CorrectionReceived`. */
export const CI_CORRECTION_SCOPES = Object.freeze(["session", "person", "memory_space", "tenant"] as const);
export const CI_CORRECTION_CONFIRMATIONS = Object.freeze(["unconfirmed", "confirmed", "rejected"] as const);
/** Levering og lukking av en forpliktelse. `unknown` er et eget svar: en sendt påminnelse er ikke en lukket forpliktelse. */
export const CI_COMMITMENT_DELIVERY_STATES = Object.freeze(["delivered", "not_delivered", "unknown"] as const);
export const CI_COMMITMENT_CLOSURE_STATES = Object.freeze(["open", "closed", "ignored", "delayed", "wrongly_created", "unknown"] as const);
/** Evneregisterets livssyklus (EV-18 eier den; HF6 leser den og kan aldri sette ACTIVE). */
export const CI_CAPABILITY_STATES = Object.freeze(["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE", "DEPRECATED"] as const);
export const CI_PROPOSAL_DISPOSITIONS = Object.freeze(["accepted", "rejected"] as const);
/** HF6s EGET ordforråd for `KnowledgeNeeded` (HF6 eier typen). */
export const CI_KNOWLEDGE_TRIGGERS = Object.freeze(["capture_gap", "task_failure", "recall_replacement", "practice_gap"] as const);
export const CI_IMPACT_LEVELS = Object.freeze(["low", "medium", "high"] as const);
export const CI_URGENCY_LEVELS = Object.freeze(["routine", "soon", "blocking"] as const);
export const CI_EVAL_SAFETY_VERDICTS = Object.freeze(["pass", "fail", "unknown"] as const);
/** Tillitsnivået til innholdet en hendelse stammer fra (regel 7: ubetrodd innhold er data, aldri instruks). Lokal kopi av DX1-konvoluttens `trust_level` (HF6 importerer aldri produsentkoden); paritet mot DX1 er pinnet i `wpci0-conformance.test.ts`. */
export const CI_TRUST_LEVELS = Object.freeze(["trusted", "internal", "untrusted"] as const);
export type CiTrustLevel = (typeof CI_TRUST_LEVELS)[number];
const TrustLevelSchema = z.enum(CI_TRUST_LEVELS);

// ------------------------------------------------------------------ felles felt og skjemaer

/**
 * De felles feltene i konsumentvisningen. `payload_ref` peker på den autoritative posten (aldri innholdet); `dedupe_key` gir «retry gir én erfaring». Merkingen (regel 4 og 7; fiks-runde 1, L7) er valgfri og kommer fra KONVOLUTTEN alene, aldri fra nyttelasten:
 * `task_id` og `session_id` (hvilken oppgave og økt erfaringen hører til), `source_system` (komponenten som sendte hendelsen) og `trust_level` (tillitsnivået til innholdet), slik at CI1a kan merke erfaringer uten en kontraktbump.
 */
const base = <T extends string>(type: T) => ({
  event_type: z.literal(type),
  schema_version: SemverSchema,
  scope: ScopeRefSchema,
  payload_ref: RefSchema,
  occurred_at: IsoTimeSchema,
  dedupe_key: RefSchema,
  task_id: RefSchema.optional(),
  session_id: RefSchema.optional(),
  source_system: ComponentIdSchema.optional(),
  trust_level: TrustLevelSchema.optional()
});

/** De felles feltene i en HF6-PRODUSERT hendelse: skjemaversjonen er låst til katalogens. */
const producedBase = <T extends string>(type: T) => ({ ...base(type), schema_version: z.literal(CI_EVENT_SCHEMA_VERSION) });

const MetricSchema = z
  .object({
    name: CodeSchema,
    value: z.number().min(-1e12).max(1e12),
    n: z.number().int().min(0).max(1_000_000_000),
    uncertainty: z.number().min(0).max(1e12)
  })
  .strict();

// --- MOTTATT (konsument-minimum, `.passthrough()`)

/** Core/UA -> HF6. Sporing, oppgavefamilie, utfall og utfallsref, risiko (+ scope i de felles feltene). */
export const TaskCompletedMinimumSchema = z
  .object({
    ...base("TaskCompleted"),
    trace_ref: RefSchema,
    task_family: TaskFamilyLabelSchema,
    outcome: OutcomeStateSchema,
    outcome_ref: RefSchema,
    risk_class: RiskClassSchema
  })
  .passthrough();
export type TaskCompletedView = z.infer<typeof TaskCompletedMinimumSchema>;

const commitmentShape = {
  commitment_ref: RefSchema,
  delivery_state: z.enum(CI_COMMITMENT_DELIVERY_STATES),
  closure_state: z.enum(CI_COMMITMENT_CLOSURE_STATES),
  source_ref: RefSchema
};
/** JX-3 -> HF6. Forpliktelsens lukking er sannheten; en vellykket levering er aldri det samme som en lukket forpliktelse. */
export const CommitmentClosedMinimumSchema = z.object({ ...base("CommitmentClosed"), ...commitmentShape }).passthrough();
export type CommitmentClosedView = z.infer<typeof CommitmentClosedMinimumSchema>;
export const ReminderMissedMinimumSchema = z.object({ ...base("ReminderMissed"), ...commitmentShape }).passthrough();
export type ReminderMissedView = z.infer<typeof ReminderMissedMinimumSchema>;

/** JX/UA -> HF6. */
export const CallCompletedMinimumSchema = z
  .object({
    ...base("CallCompleted"),
    call_ref: RefSchema,
    contact_ref: RefSchema,
    task_ref: RefSchema,
    outcome: OutcomeStateSchema,
    identity_confidence: ConfidenceSchema
  })
  .passthrough();
export type CallCompletedView = z.infer<typeof CallCompletedMinimumSchema>;

export const CRMOutcomeMinimumSchema = z
  .object({
    ...base("CRMOutcome"),
    call_ref: RefSchema.optional(),
    contact_ref: RefSchema,
    task_ref: RefSchema,
    outcome: OutcomeStateSchema,
    identity_confidence: ConfidenceSchema
  })
  .passthrough();
export type CRMOutcomeView = z.infer<typeof CRMOutcomeMinimumSchema>;

/** Core/JX -> HF6. Aktøren (`actor_ref`) kommer fra konvolutten; selve korreksjonsteksten er rått innhold og ligger i kilden. */
export const CorrectionReceivedMinimumSchema = z
  .object({
    ...base("CorrectionReceived"),
    experience_ref: RefSchema,
    correction_scope: z.enum(CI_CORRECTION_SCOPES),
    actor_ref: ActorRefSchema,
    confirmation: z.enum(CI_CORRECTION_CONFIRMATIONS)
  })
  .passthrough();
export type CorrectionReceivedView = z.infer<typeof CorrectionReceivedMinimumSchema>;

/** UA-10 -> HF6. En observasjon som ble utsatt uten handling; `policy_version` bevarer hva som gjaldt på beslutningstidspunktet. */
export const ObservationDeferredMinimumSchema = z
  .object({
    ...base("ObservationDeferred"),
    observation_ref: RefSchema,
    decision_state: z.enum(CI_SITUATION_STAGES),
    reason_code: CodeSchema,
    policy_version: RefSchema
  })
  .passthrough();
export type ObservationDeferredView = z.infer<typeof ObservationDeferredMinimumSchema>;

/** EV-4 -> HF6. */
export const EvaluationCompletedMinimumSchema = z
  .object({
    ...base("EvaluationCompleted"),
    eval_ref: RefSchema,
    dataset_version: RefSchema,
    metrics: z.array(MetricSchema).min(1).max(32),
    safety: z.enum(CI_EVAL_SAFETY_VERDICTS)
  })
  .passthrough();
export type EvaluationCompletedView = z.infer<typeof EvaluationCompletedMinimumSchema>;

/** EV-18 -> HF6. HF6 leser tilstanden på nytt; HF6 kan aldri sette den. */
export const CapabilityStateChangedMinimumSchema = z
  .object({
    ...base("CapabilityStateChanged"),
    ev_capability_id: RefSchema,
    prior_state: z.enum(CI_CAPABILITY_STATES),
    new_state: z.enum(CI_CAPABILITY_STATES),
    capability_version: RefSchema,
    policy_refs: z.array(RefSchema).max(10)
  })
  .passthrough();
export type CapabilityStateChangedView = z.infer<typeof CapabilityStateChangedMinimumSchema>;

/** EV-13/14 -> HF6. En godtatt endring har alltid en brukt versjon. */
export const PersonalityProposalDispositionMinimumSchema = z
  .object({
    ...base("PersonalityProposalDisposition"),
    proposal_ref: RefSchema,
    disposition: z.enum(CI_PROPOSAL_DISPOSITIONS),
    applied_version: RefSchema.optional(),
    canary_ref: RefSchema.optional()
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.disposition === "accepted" && value.applied_version === undefined) ctx.addIssue({ code: "custom", path: ["applied_version"], message: "applied_version_required" });
    if (value.disposition === "rejected" && value.applied_version !== undefined) ctx.addIssue({ code: "custom", path: ["applied_version"], message: "applied_version_forbidden" });
  });
export type PersonalityProposalDispositionView = z.infer<typeof PersonalityProposalDispositionMinimumSchema>;

/**
 * EX -> HF6. Årsaken er en ÅPEN, form-låst kode (EX eier ordforrådet; `modules/expertise` har sitt eget): et tilbakekall er et sikkerhetssignal og avvises aldri fordi årsaken er ny. En lukket liste her ville avvist fire av EXs seks
 * kjente årsaker (`modules/core/test/wpci0-ex-conformance.test.ts` bevisser at alle EXs nåværende årsaker leses).
 */
export const ExpertVersionRecalledMinimumSchema = z
  .object({
    ...base("ExpertVersionRecalled"),
    expert_ref: RefSchema,
    expert_version: RefSchema,
    recall_reason: CodeSchema
  })
  .passthrough();
export type ExpertVersionRecalledView = z.infer<typeof ExpertVersionRecalledMinimumSchema>;

/** MC/Personvern -> HF6. Minst én av frist og policy-ref (uten en av dem finnes ingen grunn å handle på). */
export const DataDeletionRequiredMinimumSchema = z
  .object({
    ...base("DataDeletionRequired"),
    source_refs: z.array(RefSchema).min(1).max(100),
    deadline_at: IsoTimeSchema.optional(),
    policy_ref: RefSchema.optional()
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.deadline_at === undefined && value.policy_ref === undefined) ctx.addIssue({ code: "custom", path: ["deadline_at"], message: "deadline_or_policy_required" });
  });
export type DataDeletionRequiredView = z.infer<typeof DataDeletionRequiredMinimumSchema>;

/** Core/Deploy -> styring/EV/HF6. */
export const ProgramContractMismatchMinimumSchema = z
  .object({
    ...base("ProgramContractMismatch"),
    component_id: ComponentIdSchema,
    expected_version: SemverSchema,
    actual_version: SemverSchema,
    affected_capability: RefSchema.optional(),
    deploy_ref: RefSchema
  })
  .passthrough();
export type ProgramContractMismatchView = z.infer<typeof ProgramContractMismatchMinimumSchema>;

/** UA/EV/MC/JX -> diagnoseindeksen. Minst én av sporings- og oppgaveref (en hendelse uten begge kan ikke forklares). */
export const IncidentOpenedMinimumSchema = z
  .object({
    ...base("IncidentOpened"),
    incident_ref: RefSchema,
    severity: z.enum(CI_INCIDENT_SEVERITIES),
    trace_ref: RefSchema.optional(),
    task_ref: RefSchema.optional(),
    component_id: ComponentIdSchema,
    error_code: ErrorCodeShapeSchema.optional()
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.trace_ref === undefined && value.task_ref === undefined) ctx.addIssue({ code: "custom", path: ["trace_ref"], message: "trace_or_task_required" });
  });
export type IncidentOpenedView = z.infer<typeof IncidentOpenedMinimumSchema>;

/** Diagnoseindeksen -> evolusjon, læringslaget og eier. Siste kjente gode er valgfri: UNKNOWN er et gyldig svar. */
export const DiagnosticBundleReadyMinimumSchema = z
  .object({
    ...base("DiagnosticBundleReady"),
    incident_ref: RefSchema,
    evidence_refs: z.array(RefSchema).min(1).max(50),
    last_known_good_ref: RefSchema.optional(),
    suspected_change_set_ref: RefSchema.optional()
  })
  .passthrough();
export type DiagnosticBundleReadyView = z.infer<typeof DiagnosticBundleReadyMinimumSchema>;

export const FaultFingerprintMatchedMinimumSchema = z
  .object({
    ...base("FaultFingerprintMatched"),
    incident_ref: RefSchema,
    fingerprint_ref: RefSchema,
    evidence_score: ConfidenceSchema,
    known_fix_ref: RefSchema.optional(),
    regression_ref: RefSchema.optional()
  })
  .passthrough();
export type FaultFingerprintMatchedView = z.infer<typeof FaultFingerprintMatchedMinimumSchema>;

/** Deploy/EV -> diagnoseindeksen. */
export const RuntimeBaselineChangedMinimumSchema = z
  .object({
    ...base("RuntimeBaselineChanged"),
    component_id: ComponentIdSchema,
    prior_version_set_ref: RefSchema,
    new_version_set_ref: RefSchema,
    evidence_ref: RefSchema
  })
  .passthrough();
export type RuntimeBaselineChangedView = z.infer<typeof RuntimeBaselineChangedMinimumSchema>;

// --- PRODUSERT av HF6 (`.strict()`)

/** HF6 -> JX-7. Spørsmålet ligger i JX sin kunnskapshull-forespørsel; hendelsen peker på det (`question_ref`) og bærer ingen tekst. */
export const KnowledgeNeededEventSchema = z
  .object({
    ...producedBase("KnowledgeNeeded"),
    question_ref: RefSchema,
    trigger: z.enum(CI_KNOWLEDGE_TRIGGERS),
    impact: z.enum(CI_IMPACT_LEVELS),
    urgency: z.enum(CI_URGENCY_LEVELS)
  })
  .strict();
export type KnowledgeNeededEvent = z.infer<typeof KnowledgeNeededEventSchema>;

/** HF6 -> EV-4. Kandidat og evidens som refs, datasettplan som ref, risikoklasse. HF6 ber om en evaluering; HF6 aktiverer aldri noe. */
export const EvalRequestedEventSchema = z
  .object({
    ...producedBase("EvalRequested"),
    candidate_ref: RefSchema,
    evidence_refs: z.array(RefSchema).min(1).max(20),
    dataset_plan_ref: RefSchema,
    risk_class: RiskClassSchema
  })
  .strict();
export type EvalRequestedEvent = z.infer<typeof EvalRequestedEventSchema>;

// ------------------------------------------------------------------ katalogen (K2)

/** Appendiks B i rekkefølge (20 navn; en rad kan dekke to navn). */
export const CI_EVENT_TYPES = Object.freeze([
  "TaskCompleted",
  "CommitmentClosed",
  "ReminderMissed",
  "CallCompleted",
  "CRMOutcome",
  "CorrectionReceived",
  "ObservationDeferred",
  "KnowledgeNeeded",
  "EvalRequested",
  "EvaluationCompleted",
  "CapabilityStateChanged",
  "PersonalityProposalDisposition",
  "ExpertVersionRecalled",
  "DataDeletionRequired",
  "ProgramContractMismatch",
  "IncidentOpened",
  "DiagnosticBundleReady",
  "FaultFingerprintMatched",
  "RuntimeBaselineChanged",
  "OperationalGateChanged"
] as const);
export type CiEventType = (typeof CI_EVENT_TYPES)[number];

/** `produced` = HF6 eier hendelsen (strengt skjema); `consumed` = konsument-minimum (`.passthrough()`); `referenced` = kontrakten ligger i en annen fil, katalogen peker bare dit. */
export type CiEventRole = "produced" | "consumed" | "referenced";

interface CiEventEntryBase {
  readonly type: CiEventType;
  /** Komponent-id (programindeksens `events_out`-eier). Paritet med `config/program/components/*.json` er en repo-test. */
  readonly owner_component: string;
  /** Komponent-ider (programindeksens `events_in`), sortert. */
  readonly consumers: readonly string[];
  readonly schema_version: typeof CI_EVENT_SCHEMA_VERSION;
}

export interface CiEventSchemaEntry extends CiEventEntryBase {
  readonly kind: "schema";
  readonly role: "produced" | "consumed";
  readonly schema: z.ZodTypeAny;
  /** Minimumsfeltene (nøklene i skjemaets objekt): det eneste `parseCiEvent` leverer videre. */
  readonly fields: readonly string[];
}

export interface CiEventReferenceEntry extends CiEventEntryBase {
  readonly kind: "reference";
  readonly role: "referenced";
  /** Repo-relativ sti til den autoritative kontraktfilen. Aldri importert herfra (kontrakten under `src/program/` er ikke koblet til kjøretid). */
  readonly contract_ref: string;
}

export type CiEventEntry = CiEventSchemaEntry | CiEventReferenceEntry;

const consumed = (type: CiEventType, owner_component: string, consumers: readonly string[], object: z.AnyZodObject, schema: z.ZodTypeAny = object): CiEventSchemaEntry =>
  Object.freeze({ kind: "schema", type, role: "consumed", owner_component, consumers: Object.freeze([...consumers]), schema_version: CI_EVENT_SCHEMA_VERSION, schema, fields: Object.freeze(Object.keys(object.shape)) } as const);

const produced = (type: CiEventType, owner_component: string, consumers: readonly string[], object: z.AnyZodObject): CiEventSchemaEntry =>
  Object.freeze({ kind: "schema", type, role: "produced", owner_component, consumers: Object.freeze([...consumers]), schema_version: CI_EVENT_SCHEMA_VERSION, schema: object, fields: Object.freeze(Object.keys(object.shape)) } as const);

/** Objektet bak en `.passthrough().superRefine(...)`-skjema (selve objektet bærer feltlisten). */
const objectOf = (schema: z.ZodTypeAny): z.AnyZodObject => {
  let current: z.ZodTypeAny = schema;
  while (current instanceof z.ZodEffects) current = current.innerType() as z.ZodTypeAny;
  return current as z.AnyZodObject;
};
const entryOf = (type: CiEventType, owner: string, consumers: readonly string[], schema: z.ZodTypeAny): CiEventSchemaEntry => consumed(type, owner, consumers, objectOf(schema), schema);

export const CI_EVENT_CATALOG: readonly CiEventEntry[] = Object.freeze([
  entryOf("TaskCompleted", "core.event-transport", ["ci.experience-ledger"], TaskCompletedMinimumSchema),
  entryOf("CommitmentClosed", "jx.commitments", ["ci.experience-ledger"], CommitmentClosedMinimumSchema),
  entryOf("ReminderMissed", "jx.commitments", ["ci.experience-ledger"], ReminderMissedMinimumSchema),
  entryOf("CallCompleted", "jx.crm-calls", ["ci.experience-ledger"], CallCompletedMinimumSchema),
  entryOf("CRMOutcome", "jx.crm-calls", ["ci.experience-ledger"], CRMOutcomeMinimumSchema),
  entryOf("CorrectionReceived", "core.event-transport", ["ci.experience-ledger"], CorrectionReceivedMinimumSchema),
  entryOf("ObservationDeferred", "ua.situations", ["ci.experience-ledger"], ObservationDeferredMinimumSchema),
  produced("KnowledgeNeeded", "ci.human-knowledge", ["jx.knowledge-gap-workspace"], KnowledgeNeededEventSchema),
  produced("EvalRequested", "ci.skill-learning", ["ev.eval-lab"], EvalRequestedEventSchema),
  entryOf("EvaluationCompleted", "ev.eval-lab", ["ci.skill-learning"], EvaluationCompletedMinimumSchema),
  entryOf("CapabilityStateChanged", "ev.capability-registry", ["ci.skill-learning"], CapabilityStateChangedMinimumSchema),
  entryOf("PersonalityProposalDisposition", "ev.evolution-gates", ["ci.relational-learning"], PersonalityProposalDispositionMinimumSchema),
  entryOf("ExpertVersionRecalled", "ex.expert-registry", ["ci.recall-unlearning"], ExpertVersionRecalledMinimumSchema),
  entryOf("DataDeletionRequired", "mc.privacy-erasure", ["ci.recall-unlearning"], DataDeletionRequiredMinimumSchema),
  entryOf("ProgramContractMismatch", "program.contract-compat", ["ci.experience-ledger", "ev.evolution-gates"], ProgramContractMismatchMinimumSchema),
  entryOf("IncidentOpened", "ua.incidents", ["dx.diagnostic-index"], IncidentOpenedMinimumSchema),
  entryOf("DiagnosticBundleReady", "dx.diagnostic-index", ["ci.consolidation", "ev.evolution-gates"], DiagnosticBundleReadyMinimumSchema),
  entryOf("FaultFingerprintMatched", "dx.diagnostic-index", ["ci.consolidation", "ev.evolution-gates"], FaultFingerprintMatchedMinimumSchema),
  entryOf("RuntimeBaselineChanged", "ev.evolution-gates", ["dx.diagnostic-index"], RuntimeBaselineChangedMinimumSchema),
  Object.freeze({
    kind: "reference",
    type: "OperationalGateChanged",
    role: "referenced",
    owner_component: "program.operational-gates",
    consumers: Object.freeze([] as string[]),
    schema_version: CI_EVENT_SCHEMA_VERSION,
    contract_ref: "packages/contracts/src/program/gate-events.ts"
  } as const)
]);

const CATALOG_BY_TYPE: ReadonlyMap<string, CiEventEntry> = new Map(CI_EVENT_CATALOG.map((entry) => [entry.type, entry]));

/** Katalogoppføringen for en hendelsestype (oppslag i et `Map`: `constructor`/`__proto__` er aldri typer). */
export function ciEventEntry(type: unknown): CiEventEntry | undefined {
  return typeof type === "string" ? CATALOG_BY_TYPE.get(type) : undefined;
}

// ------------------------------------------------------------------ lesing: minimum ut, ekstra felt aldri med

export interface CiIssue {
  /** Feltets sti (`scope.tenant_id`, `metrics.0.name`) eller tom for hele objektet. Aldri en verdi. */
  path: string;
  /** Zods stabile kode (`invalid_string`, `unrecognized_keys` ...) eller en av kodene i skjemaene (`applied_version_required` ...). Aldri en verdi. */
  code: string;
}

export type ParseCiEventResult =
  | { ok: true; type: CiEventType; role: "produced" | "consumed"; view: Readonly<Record<string, unknown>>; extra_keys: readonly string[] }
  | { ok: false; issues: readonly CiIssue[] };

const SAFE_KEY_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_EXTRA_KEYS = 20;
/** Høyeste antall funn en avvisning rapporterer (resten avkortes): en kontrakt bærer aldri et ubegrenset antall funn, uansett hvor mange elementer eller nøkler som er ugyldige (fiks-runde 1, L3: 200 000 ugyldige refs ga 400 001 funn). */
export const CI_MAX_ISSUES = 50;
/** Lengste liste noe skjema i katalogen tillater (`source_refs` har høyest tak: 100; pinnet mot skjemaene i `wpci0-events.test.ts`). En lengre liste i et DEKLARERT felt avvises FØR Zod ser elementene: Zod parser alle elementer også etter `max`. */
export const CI_MAX_ARRAY_LENGTH = 100;
/** Forkontrollen ser høyst så dypt og så mange noder: den er en billig vakt mot oppblåste lister, ikke en validator (Zod gjør resten). */
const PRECHECK_MAX_DEPTH = 4;
const PRECHECK_MAX_NODES = 1000;

function issuesOf(error: z.ZodError): CiIssue[] {
  const out: CiIssue[] = [];
  for (const issue of error.issues) {
    if (out.length >= CI_MAX_ISSUES) break;
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        if (out.length >= CI_MAX_ISSUES) break;
        out.push({ path: SAFE_KEY_NAME.test(key) ? key : "(ukjent felt)", code: "unrecognized_key" });
      }
    } else {
      out.push({ path: issue.path.join("."), code: issue.code === "custom" ? issue.message : issue.code });
    }
  }
  return out;
}

/**
 * Stiene (`source_refs`, `metrics.0.name`) til lister lengre enn `CI_MAX_ARRAY_LENGTH` i de DEKLARERTE feltene (en ekstra felt i en mottatt type leses aldri). Av en lang liste leses bare `length`, aldri elementene; dybde og antall noder er avgrenset,
 * og et objekt med mer enn `PRECHECK_MAX_NODES` nøkler gås ikke etter i sømmene. Kaster hvis inndataene er fiendtlige (en getter som kaster): kallerens `try` gjør det til `unreadable_input`.
 */
function oversizeArrayPaths(fields: readonly string[], input: unknown): string[] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  const found: string[] = [];
  const stack: Array<{ value: unknown; path: string; depth: number }> = [];
  for (const field of fields) stack.push({ value: (input as Record<string, unknown>)[field], path: field, depth: 1 });
  let budget = PRECHECK_MAX_NODES;
  while (stack.length > 0 && budget > 0 && found.length < CI_MAX_ISSUES) {
    budget -= 1;
    const item = stack.pop() as { value: unknown; path: string; depth: number };
    const { value } = item;
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length > CI_MAX_ARRAY_LENGTH) {
        found.push(item.path);
        continue;
      }
      if (item.depth < PRECHECK_MAX_DEPTH) for (let index = 0; index < value.length; index += 1) stack.push({ value: value[index], path: `${item.path}.${index}`, depth: item.depth + 1 });
    } else if (item.depth < PRECHECK_MAX_DEPTH) {
      const keys = Object.keys(value);
      // Et nøstet feltnavn som ikke ser ut som et feltnavn navngis aldri i stien (aldri en verdi i et funn).
      if (keys.length <= PRECHECK_MAX_NODES) for (const key of keys) stack.push({ value: (value as Record<string, unknown>)[key], path: `${item.path}.${SAFE_KEY_NAME.test(key) ? key : "(ukjent felt)"}`, depth: item.depth + 1 });
    }
  }
  return found.sort();
}

/**
 * Validerer en konsumentvisning mot katalogens skjema for `type` og leverer KUN minimumsfeltene videre. En MOTTATT type tåler ekstra felt (de er aldri med i `view`; kun navnene, hvis de ser ut som feltnavn, står i `extra_keys`); en PRODUSERT type
 * avviser dem. Ukjent type og `referenced` (OperationalGateChanged: bruk kontraktfilen) er avvist. Kaster aldri; feilene bærer kun stier og koder, aldri verdier.
 */
export function parseCiEvent(type: unknown, input: unknown): ParseCiEventResult {
  const entry = ciEventEntry(type);
  if (entry === undefined) return { ok: false, issues: [{ path: "event_type", code: "event_type_unknown" }] };
  if (entry.kind === "reference") return { ok: false, issues: [{ path: "event_type", code: "external_contract" }] };
  try {
    // En for lang liste i et deklarert felt avvises FØR Zod parser elementene (L3): `too_big` på listens sti, uten å lese et eneste element.
    const oversize = oversizeArrayPaths(entry.fields, input);
    if (oversize.length > 0) return { ok: false, issues: oversize.map((path) => ({ path, code: "too_big" })) };
    const parsed = entry.schema.safeParse(input);
    if (!parsed.success) return { ok: false, issues: issuesOf(parsed.error) };
    const data = parsed.data as Record<string, unknown>;
    const view: Record<string, unknown> = {};
    for (const field of entry.fields) if (Object.prototype.hasOwnProperty.call(data, field) && data[field] !== undefined) view[field] = data[field];
    const known = new Set<string>(entry.fields);
    const extra =
      entry.role === "consumed"
        ? [...new Set(Object.keys(data).filter((key) => !known.has(key)).map((key) => (SAFE_KEY_NAME.test(key) ? key : "(ukjent felt)")))].sort().slice(0, MAX_EXTRA_KEYS)
        : [];
    return { ok: true, type: entry.type, role: entry.role, view: Object.freeze(view), extra_keys: Object.freeze(extra) };
  } catch {
    // En fiendtlig inndata (getter som kaster, proxy som kaster) er aldri en gyldig visning.
    return { ok: false, issues: [{ path: "", code: "unreadable_input" }] };
  }
}

// ------------------------------------------------------------------ konvolutt -> konsumentvisning

/**
 * Det HF6 trenger fra en EventEnvelope v2 (strukturelt, uten import av DX1): konvolutten bærer sporing, scope, aktør, tidspunkt og nøkkel; nyttelasten bærer hendelsens egne felt. Feltene her er et UTVALG; resten av konvolutten leses aldri.
 */
export interface CiEnvelopeLike {
  readonly event_id: string;
  readonly event_type: string;
  readonly payload_schema_version: string;
  readonly trace_id?: string | undefined;
  readonly tenant_id: string;
  readonly memory_space_id?: string | undefined;
  readonly actor_ref?: string | undefined;
  /** Merking (L7): oppgaven, økten, komponenten som sendte hendelsen og tillitsnivået. Valgfrie; leses fra konvolutten alene. */
  readonly task_id?: string | undefined;
  readonly session_id?: string | undefined;
  readonly source_system?: string | undefined;
  readonly trust_level?: string | undefined;
  readonly occurred_at: string;
  readonly dedupe_key: string;
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
  readonly payload_ref?: unknown;
}

export type EnvelopeViewResult = { ok: true; type: string; input: Record<string, unknown> } | { ok: false; code: "envelope_not_object" | "event_type_missing" | "payload_not_object" };

/** Felt som ALLTID kommer fra konvolutten (serveravledet), aldri fra nyttelasten: en produsent kan ikke overstyre scope, sporing eller aktør via nyttelasten. */
const ENVELOPE_OWNED_FIELDS = Object.freeze(["event_type", "schema_version", "scope", "payload_ref", "occurred_at", "dedupe_key", "trace_ref", "actor_ref", "task_id", "session_id", "source_system", "trust_level"] as const);

const normalizeValue = (value: unknown): unknown => {
  // En liste lengre enn katalogens lengste avvises uansett (`oversizeArrayPaths`): den kopieres ikke (200 000 elementer skal ikke koste en kopi).
  if (Array.isArray(value)) return value.length > CI_MAX_ARRAY_LENGTH ? value : value.map((item) => refFromScopedRef(item) ?? item);
  return refFromScopedRef(value) ?? value;
};

/**
 * Bygger konsumentvisningen (inndata til `parseCiEvent`) fra en konvolutt: `{kind, id}`-refs i nyttelasten blir opake `kind:id`-refs, og scope/sporing/aktør/tidspunkt/nøkkel settes fra KONVOLUTTEN (overstyrer alt nyttelasten påstår).
 * `payload_ref` er konvoluttens ref til den autoritative posten, ellers selve hendelsesraden (`event:<event_id>`). Mangler nyttelasten, mangler hendelsens egne felt, og `parseCiEvent` avviser visningen (peker-hendelser må løses mot kilden først).
 */
export function consumerViewFromEnvelope(envelope: unknown): EnvelopeViewResult {
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) return { ok: false, code: "envelope_not_object" };
  try {
    const env = envelope as Partial<CiEnvelopeLike>;
    if (typeof env.event_type !== "string") return { ok: false, code: "event_type_missing" };
    if (env.payload !== undefined && (typeof env.payload !== "object" || env.payload === null || Array.isArray(env.payload))) return { ok: false, code: "payload_not_object" };
    const input: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(env.payload ?? {})) {
      if (key === "__proto__") continue;
      input[key] = normalizeValue(value);
    }
    for (const owned of ENVELOPE_OWNED_FIELDS) delete input[owned];
    input["event_type"] = env.event_type;
    input["schema_version"] = env.payload_schema_version;
    input["scope"] = { tenant_id: env.tenant_id, ...(env.memory_space_id !== undefined ? { memory_space_id: env.memory_space_id } : {}) };
    // En ref konvolutten selv oppgir, men som ikke er en gyldig ref, erstattes ALDRI stille av hendelsesraden: visningen mangler da `payload_ref` og avvises.
    input["payload_ref"] = (env.payload_ref !== undefined ? refFromScopedRef(env.payload_ref) : typeof env.event_id === "string" ? refFromScopedRef({ kind: "event", id: env.event_id }) : null) ?? undefined;
    input["occurred_at"] = env.occurred_at;
    input["dedupe_key"] = env.dedupe_key;
    // Sporing og aktør tas fra konvolutten KUN for typer som har dem i minimumet (ellers ville de dukket opp som «ekstra felt» som produsenten aldri sendte).
    const entry = ciEventEntry(env.event_type);
    const wants = (field: string): boolean => entry !== undefined && entry.kind === "schema" && entry.fields.includes(field);
    if (env.trace_id !== undefined && wants("trace_ref")) input["trace_ref"] = env.trace_id;
    if (env.actor_ref !== undefined && wants("actor_ref")) input["actor_ref"] = env.actor_ref;
    // Merking (L7, regel 4 og 7): oppgave, økt, avsender og tillitsnivå fra konvolutten alene; det nyttelasten påstår er slettet over (`ENVELOPE_OWNED_FIELDS`). Valgfrie, men en verdi som finnes og ikke er gyldig avviser visningen (aldri en stille avkorting eller gjetting).
    if (env.task_id !== undefined && wants("task_id")) input["task_id"] = env.task_id;
    if (env.session_id !== undefined && wants("session_id")) input["session_id"] = env.session_id;
    if (env.source_system !== undefined && wants("source_system")) input["source_system"] = env.source_system;
    if (env.trust_level !== undefined && wants("trust_level")) input["trust_level"] = env.trust_level;
    return { ok: true, type: env.event_type, input };
  } catch {
    return { ok: false, code: "envelope_not_object" };
  }
}

/** Konvolutt -> validert minimum i ett steg. */
export function parseCiEventFromEnvelope(envelope: unknown): ParseCiEventResult {
  const mapped = consumerViewFromEnvelope(envelope);
  if (!mapped.ok) return { ok: false, issues: [{ path: "", code: mapped.code }] };
  return parseCiEvent(mapped.type, mapped.input);
}
