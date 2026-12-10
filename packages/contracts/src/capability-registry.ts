import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalStringify } from "./canonical.ts";
import { CapabilityClassSchema, type CapabilityClass, type JsonValue } from "./capability.ts";
import { CORRELATION_ID_FORMAT } from "./trace-context.ts";

/**
 * WP-EV18 (HF2 EV-18 del a, HF6 §9/D-CI-19): KONTRAKTENE for registeret over lærte evner (skills). Dette er den ENESTE flaten HF6 (læringsprojeksjonen, CI-3) og en senere gateway-hook importerer: de importerer ALDRI
 * modulen `@jarvis/capability-registry` (unngår syklus, og skrive-API-et ligger bevisst ikke her). Filen har derfor kun tilstander, formater, porter, visninger, lese-grensesnittet og hendelsesnyttelasten; ingen
 * kjøretidskode utover ren validering og kjede-hashen.
 *
 * EIERSKAP: livssyklusen eies av registeret, ikke av læringslaget. Læringslaget (HF6) leser tilstanden og kan be om en gjennomgang; det kan verken opprette en parallell skill-autoritet eller sette `ACTIVE`. Lese-grensesnittet
 * (`CapabilityRegistryReader`) har derfor ingen skrivemetode for tilstand: den eneste skrivende metoden er `requestReview`, som bare legger en FORESPØRSEL (en ny rad i en egen, append-only tabell; den endrer aldri en tilstand). En test (`wpev18-tripwires`) leser
 * denne filen med TypeScript-parseren og feller enhver metode som ikke står på den lukkede listen.
 *
 * LIVSSYKLUS (HF2 §25): DISCOVERED -> SANDBOX -> VERIFIED -> APPROVED -> ACTIVE, og enhver ikke-terminal tilstand -> DEPRECATED (terminal; en ny versjon er en ny rad fra DISCOVERED). Tilstanden er PR (skill, versjon).
 * Aktørmatrisen og beviskravene per kant ligger i modulen (`lifecycle.ts`) og speiles av databasen (migrasjon 284); her står kun ordforrådet.
 *
 * DATAEIERSKAP: en skill REFERERER verktøy (`tool_id`, `action`) i verktøyregisteret/connector-manifestene; den kopierer aldri klassetabellen (risiko, effekt, nett, sensitivitet). `CatalogEntry` er DATA modulen får inn gjennom
 * `CapabilityCatalogPort`; modulen importerer aldri verktøyregisteret, connector-registeret eller SDK-et.
 */

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Ordforråd
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Livssyklusen (HF2 §25). Rekkefølgen er fremdriftsrekkefølgen; `DEPRECATED` er terminal. */
export const CAPABILITY_STATES = Object.freeze(["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE", "DEPRECATED"] as const);
export type CapabilityState = (typeof CAPABILITY_STATES)[number];
export const CapabilityStateSchema = z.enum(CAPABILITY_STATES);

/**
 * Hvem som kan stå bak en overgang. `learning_projection` (HF6) kan ALDRI gjøre en overgang (kun `requestReview`); `system_seed` kan kun gjøre seed-overgangen (ingen -> ACTIVE, `origin = grandfathered`, én gang per skill).
 */
export const CAPABILITY_ACTOR_KINDS = Object.freeze(["discovery", "evolution_pipeline", "release_pipeline", "owner", "learning_projection", "system_seed"] as const);
export type CapabilityActorKind = (typeof CAPABILITY_ACTOR_KINDS)[number];
export const CapabilityActorKindSchema = z.enum(CAPABILITY_ACTOR_KINDS);

/** Hvor en skill kommer fra: `grandfathered` = eksisterende verktøy seedet ACTIVE én gang per tenant; `discovered` = oppdaget av en pipeline; `manual` = registrert av eieren. */
export const CAPABILITY_ORIGINS = Object.freeze(["grandfathered", "discovered", "manual"] as const);
export type CapabilityOrigin = (typeof CAPABILITY_ORIGINS)[number];
export const CapabilityOriginSchema = z.enum(CAPABILITY_ORIGINS);

/**
 * Endringsklassene E0-E3 slik EV-0-konstitusjonen definerer dem (`EvChangeClassSchema` i `modules/self-modification/src/constitution.ts`; paritet er pinnet av en test). BEVISST en kopi: kontrakter importerer aldri en modul.
 * En skill er minst E1; E0 (auto) finnes ikke for en skill, og E3 (forbudt for Evolution Engine) avvises ved registrering.
 */
export const CAPABILITY_E_CLASSES = Object.freeze(["E0", "E1", "E2", "E3"] as const);
export type CapabilityEClass = (typeof CAPABILITY_E_CLASSES)[number];

/**
 * Aktiveringsklassene en LAGRET skill-versjon kan ha. E3 (rører beskyttede stier, policy, authority eller credentials) kan KUN ha en seedet, `grandfathered` versjon (de eksisterende authority-verktøyene registeret fører, D-41): den er
 * frosset (eneste overgang er avvikling, kun av eieren). En NY registrering som utledes til E3 avvises alltid.
 */
export const CAPABILITY_ACTIVATION_CLASSES = Object.freeze(["E1", "E2", "E3"] as const);
export type CapabilityActivationClass = (typeof CAPABILITY_ACTIVATION_CLASSES)[number];
export const CapabilityActivationClassSchema = z.enum(CAPABILITY_ACTIVATION_CLASSES);

/** Klassene en NY registrering kan ha (E3 avvises). */
export const CAPABILITY_REGISTRABLE_CLASSES = Object.freeze(["E1", "E2"] as const);
export type CapabilityRegistrableClass = (typeof CAPABILITY_REGISTRABLE_CLASSES)[number];

/** Hvilket bevis en overgang bærer (`evidence.kind`). Én verdi per kant/aktør (se `lifecycle.ts`). */
export const CAPABILITY_EVIDENCE_KINDS = Object.freeze(["registration", "baseline", "sandbox_run", "eval_result", "owner_approval", "canary", "deprecation"] as const);
export type CapabilityEvidenceKind = (typeof CAPABILITY_EVIDENCE_KINDS)[number];

/** Lukket ordforråd for hvorfor en skill avvikles (aldri fritekst). */
export const CAPABILITY_DEPRECATION_REASONS = Object.freeze(["superseded", "owner_decision", "drift_detected", "eval_regression", "recalled", "policy_change", "tool_removed"] as const);
export type CapabilityDeprecationReason = (typeof CAPABILITY_DEPRECATION_REASONS)[number];

/** Lukket ordforråd for en gjennomgangsforespørsel fra læring/oppdagelse (aldri fritekst). */
export const CAPABILITY_REVIEW_REASONS = Object.freeze([
  "validated_evidence", "degraded_evidence", "recalled_evidence", "drift_detected", "tool_missing", "class_changed", "promotion_candidate", "owner_attention"
] as const);
export type CapabilityReviewReason = (typeof CAPABILITY_REVIEW_REASONS)[number];

/** Aktørene som kan legge en gjennomgangsforespørsel (alle unntatt `system_seed`). */
export const CAPABILITY_REVIEW_REQUESTERS = Object.freeze(["discovery", "evolution_pipeline", "release_pipeline", "owner", "learning_projection"] as const);
export type CapabilityReviewRequester = (typeof CAPABILITY_REVIEW_REQUESTERS)[number];

/** Minnerom (`memory_space_id`, speiler `MemorySpaceSchema`/CHECK-listene i migrasjonene). En skill deklarerer hvilke den leser/skriver. */
export const CAPABILITY_MEMORY_SPACES = Object.freeze(["personal", "business", "project", "health", "home", "guest", "shared"] as const);
export type CapabilityMemorySpace = (typeof CAPABILITY_MEMORY_SPACES)[number];

/** Modellkrav-flaggene fra modellprofilene (`ModelCapability` i `modules/model-gateway`; paritet er pinnet av en test). */
export const CAPABILITY_MODEL_FLAGS = Object.freeze(["text", "reasoning", "vision", "tool_calling", "structured_output", "streaming"] as const);
export type CapabilityModelFlag = (typeof CAPABILITY_MODEL_FLAGS)[number];

/** Fakta-ordforrådet fra `ToolManifestEntry` (effekt, nettverksmål, sensitivitet); paritet mot manifestet er pinnet av fixture-testen. */
export const CAPABILITY_TOOL_EFFECTS = Object.freeze(["read", "write", "send", "pay", "delete", "control"] as const);
export type CapabilityToolEffect = (typeof CAPABILITY_TOOL_EFFECTS)[number];
export const CAPABILITY_TOOL_NETWORKS = Object.freeze(["none", "vendor", "owner_configured_url"] as const);
export type CapabilityToolNetwork = (typeof CAPABILITY_TOOL_NETWORKS)[number];
export const CAPABILITY_TOOL_SENSITIVITIES = Object.freeze(["public", "private", "business", "restricted"] as const);
export type CapabilityToolSensitivity = (typeof CAPABILITY_TOOL_SENSITIVITIES)[number];

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Formater (alle låst: ingen fritekst i noe som lagres eller sendes)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Stabil, opak skill-id: `cap_` + 24 små heksadesimale tegn. */
export const CAPABILITY_ID_FORMAT = /^cap_[0-9a-f]{24}$/;
/** Lesbar, stabil etikett (`tool_id.action` for en seedet skill). */
export const CAPABILITY_SLUG_FORMAT = /^(?=.{1,120}$)[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
/** Semver uten forhåndsversjon eller bygg (`1.0.0`): en skill-versjon er et rent tall-triplett. */
export const CAPABILITY_VERSION_FORMAT = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;
/** Opak referanse (en PEKER, aldri innhold): ID-alfabetet, høyst 100 tegn (et `kategori:`-prefiks i en policy-ref holder seg under 120). */
export const CAPABILITY_REF_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** Aktør-referanse: pseudonym (`user:<id>` for en person, `service:<id>` for en tjeneste); aldri et navn. */
export const CAPABILITY_ACTOR_REF_FORMAT = /^(?:user|service):[A-Za-z0-9._-]{1,128}$/;
/** Komponent-id som kilde (`ev.evolution-pipeline`). */
export const CAPABILITY_SOURCE_FORMAT = /^[a-z][a-z0-9_.-]{1,63}$/;
export const CAPABILITY_SHA256_FORMAT = /^[0-9a-f]{64}$/;
/** Verktøy-id og handling slik manifestet skriver dem (`ACTION_KEY` i connector-SDK-et deler dem i to). */
export const CAPABILITY_TOOL_ID_FORMAT = /^[a-z][a-z0-9_-]{0,40}$/;
export const CAPABILITY_TOOL_ACTION_FORMAT = /^[a-z][a-z0-9_]{0,60}$/;
/** Policy-referanse i `CapabilityStateChanged`: `kategori:ref` (godkjenning, eval, sandbox, canary, grunn). */
export const CAPABILITY_POLICY_REF_FORMAT = /^[a-z]{3,12}:[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** Lengste tillatte levetid for en aktiveringsgodkjenning (utløp minus utstedelse): samme tak som signerte godkjenninger (`APPROVAL_MAX_TTL_MS`). */
export const CAPABILITY_APPROVAL_MAX_TTL_MS = 5 * 60 * 1000;
/** Toleranse for klokkeforskjell mellom autoriteten og registeret. */
export const CAPABILITY_APPROVAL_MAX_CLOCK_SKEW_MS = 30 * 1000;
/** Taket per side for `transitionsSince` og `list`. */
export const CAPABILITY_PAGE_MAX = 500;

export const CapabilityRefSchema = z.string().regex(CAPABILITY_REF_FORMAT);

/**
 * Prefikser registeret selv bruker på AVLEDEDE idempotensnøkler: avvikling av forrige ACTIVE ved en aktivering (`sup.`), seeding (`seed.`) og drift-forespørsler (`drift.`). En kaller kan aldri sende en nøkkel med et av dem (en forhåndsbrukt nøkkel
 * kunne ellers blokkert en aktivering eller avbrutt en seeding varig, siden loggen er append-only), og avledede nøkler starter alltid med et av dem: nøkkelrommene kan derfor aldri kollidere.
 */
export const CAPABILITY_RESERVED_KEY_PREFIXES = Object.freeze(["sup.", "seed.", "drift."] as const);
export const isReservedCapabilityKey = (key: string): boolean => CAPABILITY_RESERVED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));

const TRACE_URL_SCHEME = /^(?:https?|ftps?|sftp|ssh|file|mailto|tel|sms|data|javascript|wss?|git):|^www\./i;
const TRACE_PERSONAL_PREFIX = /^(?:id|card|ssn|nin|fnr|pnr|iban|passport|phone|mobile|email|mail|name):/i;
const TRACE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type CapabilityTraceRefProblem = "url_scheme" | "personal_prefix" | "numeric_only";

/**
 * Hvorfor en sporings-ref (`task_id`, `session_id`) ikke kan sendes videre til læringslaget (HF6 CI0 `RefSchema`): en URL, en personlig kategori (`email:`, `phone:`, `name:` ...) eller rene tall (kan være et telefonnummer) er aldri en ref til en kilde.
 * Registeret avviser dem ved inngangen i stedet for å sende en hendelse konsumenten må forkaste. Paritet mot CI0s `refProblem` er pinnet av `wpev18-events.test.ts`.
 */
export function capabilityTraceRefProblem(value: string): CapabilityTraceRefProblem | null {
  if (TRACE_URL_SCHEME.test(value)) return "url_scheme";
  if (TRACE_PERSONAL_PREFIX.test(value)) return "personal_prefix";
  if (!/[A-Za-z]/.test(value) && (value.match(/[0-9]/g)?.length ?? 0) >= 7 && !TRACE_UUID.test(value)) return "numeric_only";
  return null;
}

/** En ref som også er lovlig i hendelsen (`task_id`/`session_id`). */
export const CapabilityTraceRefSchema = CapabilityRefSchema.superRefine((value, ctx) => {
  const problem = capabilityTraceRefProblem(value);
  if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
});
export const CapabilityActorRefSchema = z.string().regex(CAPABILITY_ACTOR_REF_FORMAT);
export const CapabilitySourceSchema = z.string().regex(CAPABILITY_SOURCE_FORMAT);
export const CapabilitySha256Schema = z.string().regex(CAPABILITY_SHA256_FORMAT);
export const CapabilityVersionSchema = z.string().regex(CAPABILITY_VERSION_FORMAT);
export const CapabilityIdSchema = z.string().regex(CAPABILITY_ID_FORMAT);
/** Samme alfabet som `tenant_id` i EventEnvelope v2 (A-L4/B-I6): en tenant-id utenfor det kan aldri bære en hendelse, og en binding eller gjennomgangsforespørsel for den er aldri gyldig. Hemmelighetsformede ider avvises av registeret selv (kontraktene kjenner ikke skanneren). */
const TenantIdSchema = z.string().regex(CORRELATION_ID_FORMAT);
const IsoTimeSchema = z.string().datetime();

/** Aktøren bak en overgang: type + pseudonym-referanse. En person er `user:`, alt annet er `service:` (håndheves av `lifecycle.ts`). */
export const CapabilityActorSchema = z.object({ kind: CapabilityActorKindSchema, ref: CapabilityActorRefSchema }).strict();
export type CapabilityActor = z.infer<typeof CapabilityActorSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Katalogen: DATA fra verktøyregisteret/connector-manifestene (modulen importerer dem aldri)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** En skills referanse til et verktøy i verktøyregisteret/connector-manifestene: `(tool_id, action)`. Aldri en kopi av klassetabellen. */
export const CapabilityToolRefSchema = z.object({ tool_id: z.string().regex(CAPABILITY_TOOL_ID_FORMAT), action: z.string().regex(CAPABILITY_TOOL_ACTION_FORMAT) }).strict();
export type CapabilityToolRef = z.infer<typeof CapabilityToolRefSchema>;

/** Faktaene registeret trenger for å utlede klassen (fra `ToolManifestEntry`): risiko A-D, effekt, nettverksmål, sensitivitet og step-up. */
export const CatalogEntrySchema = z
  .object({
    tool_id: z.string().regex(CAPABILITY_TOOL_ID_FORMAT),
    action: z.string().regex(CAPABILITY_TOOL_ACTION_FORMAT),
    risk: CapabilityClassSchema,
    effect: z.enum(CAPABILITY_TOOL_EFFECTS),
    network: z.enum(CAPABILITY_TOOL_NETWORKS),
    sensitivity: z.enum(CAPABILITY_TOOL_SENSITIVITIES),
    step_up_required: z.boolean(),
    /** Hvilken kilde oppføringen kommer fra (verktøymanifestet eller et connector-SDK-manifest). Informativ; reglene bruker kun faktaene over. */
    source: z.enum(["tool_manifest", "connector_sdk"])
  })
  .strict();
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

/** Et D-41-gap i et connector-manifest (`d41_audit.gaps`): kapabilitet leverandøren tilbyr, men som ikke er bygget. Aldri stille utelatt; føres som avledet projeksjon, ikke lagret. */
export const CatalogGapSchema = z
  .object({
    connector_id: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
    capability: z.string().min(1).max(240),
    status: z.enum(["DEFERRED", "PARTIAL"]),
    reason: z.string().min(1).max(500)
  })
  .strict();
export type CatalogGap = z.infer<typeof CatalogGapSchema>;

/** Katalogporten: input er DATA fra verktøyregisteret, `ToolManifestEntry`, `CONNECTOR_REGISTRY` og SDK-manifestene (en adapter utenfor modulen leser dem). */
export interface CapabilityCatalogPort {
  entries(): Promise<readonly CatalogEntry[]>;
  gaps(): Promise<readonly CatalogGap[]>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Aktiveringsautoriteten (signert godkjenning bundet til nøyaktig denne overgangen)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Tilstandene en eier-godkjenning kan gjelde (APPROVED og ACTIVE; alt annet krever ingen godkjenning). */
export const CAPABILITY_APPROVAL_TARGETS = Object.freeze(["APPROVED", "ACTIVE"] as const);
export type CapabilityApprovalTarget = (typeof CAPABILITY_APPROVAL_TARGETS)[number];

/** Bindingen en godkjenning MÅ ha: tenant, skill, versjon, spesifikasjonens hash og MÅLTILSTANDEN. En godkjenning for en annen versjon, hash, tenant eller måltilstand avvises. */
export const ActivationBindingSchema = z
  .object({
    tenant_id: TenantIdSchema,
    ev_capability_id: CapabilityIdSchema,
    version: CapabilityVersionSchema,
    spec_hash: CapabilitySha256Schema,
    target_state: z.enum(CAPABILITY_APPROVAL_TARGETS)
  })
  .strict();
export type ActivationBinding = z.infer<typeof ActivationBindingSchema>;

/** Det autoriteten bekrefter om en godkjenning. Registeret STOLER IKKE på det: hvert felt sammenlignes på nytt mot den ventede bindingen. */
export const ActivationApprovalSchema = z
  .object({
    approval_ref: CapabilityRefSchema,
    binding: ActivationBindingSchema,
    approver_kind: z.literal("owner"),
    approver_ref: CapabilityActorRefSchema,
    issued_at: IsoTimeSchema,
    expires_at: IsoTimeSchema
  })
  .strict();
export type ActivationApproval = z.infer<typeof ActivationApprovalSchema>;

export const ACTIVATION_REJECTION_REASONS = Object.freeze(["unknown_ref", "invalid_signature", "revoked", "malformed", "unavailable"] as const);
export type ActivationRejectionReason = (typeof ACTIVATION_REJECTION_REASONS)[number];
export const isActivationRejectionReason = (value: unknown): value is ActivationRejectionReason => typeof value === "string" && (ACTIVATION_REJECTION_REASONS as readonly string[]).includes(value);

/**
 * Svaret fra aktiveringsautoriteten, STRENGT: `ok` er den boolske `true` (med en komplett godkjenning) eller den boolske `false` (med en årsak fra det lukkede ordforrådet). Alt annet (`ok: "false"`, ekstra felt, `__proto__`, feil typer, `undefined`,
 * `null`) er IKKE en godkjenning. Registeret parser svaret til en frisk kopi én gang (en getter som endrer verdi, eller et objekt som endres etterpå, får ingen effekt) og ekkoer aldri portens egen tekst.
 */
export const ActivationVerdictSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), approval: ActivationApprovalSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(ACTIVATION_REJECTION_REASONS) }).strict()
]);
export type ActivationVerdict = z.infer<typeof ActivationVerdictSchema>;

/**
 * Porten mot aktiveringsautoriteten (Policy Gateway/owner-controls med enhetssignert step-up; bygges ved kobling i EV18c/EV22). `verify` leser og validerer en referanse mot autoriteten og returnerer de BUNDNE faktaene.
 * Porten FORBRUKER ingenting: engangsbruk håndheves av registeret selv (`UNIQUE (tenant_id, approval_ref)`), slik at en godkjenning aldri brennes av en overgang som til slutt avvises.
 */
export interface ActivationAuthorityPort {
  verify(approvalRef: string, expected: ActivationBinding): Promise<ActivationVerdict>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Hendelsen (HF6 App B): CapabilityStateChanged
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const CAPABILITY_STATE_CHANGED_EVENT = "CapabilityStateChanged";
export const CAPABILITY_STATE_CHANGED_SCHEMA_VERSION = "1.0.0";
/** Programindeksens eier av hendelsestypen (komponent-id). */
export const CAPABILITY_REGISTRY_COMPONENT_ID = "ev.capability-registry";

/**
 * Versjonen slik HENDELSEN bærer den: `v` + semver (`v1.0.0`). HF6s `RefSchema` (CI0) avviser en ref med sju sifre eller flere uten en eneste bokstav (den kan være et telefonnummer), mens registerets semver tillater for eksempel `12.34.567`.
 * `v`-prefikset gjør versjonen til en lovlig ref for ALLE lovlige registerversjoner uten å endre CI0 (egenskapstest i `wpev18-events.test.ts`). Den kanoniske versjonen står uendret i databasen og i `transitionsSince`.
 */
export const CAPABILITY_EVENT_VERSION_FORMAT = /^v(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;
export const capabilityEventVersion = (version: string): string => `v${version}`;
/** Registerets kanoniske versjon for en hendelsesversjon (`v1.2.3` gir `1.2.3`), eller null når den ikke er en. */
export const capabilityVersionFromEvent = (eventVersion: string): string | null => (CAPABILITY_EVENT_VERSION_FORMAT.test(eventVersion) ? eventVersion.slice(1) : null);

/**
 * `CapabilityStateChanged` (App B: skill-id, forrige/ny tilstand, versjon og policy-referanser). Sendes KUN ved en ekte tilstandsendring (begge tilstander finnes): opprettelse og seeding har ingen forrige tilstand og leses
 * i stedet via `transitionsSince`, som er den autoritative, kjedede strømmen. Kun refs, enum og versjon: aldri innhold. Scope (tenant), aktør og sporing ligger i konvolutten.
 */
export const CapabilityStateChangedPayloadSchema = z
  .object({
    ev_capability_id: CapabilityIdSchema,
    prior_state: CapabilityStateSchema,
    new_state: CapabilityStateSchema,
    capability_version: z.string().regex(CAPABILITY_EVENT_VERSION_FORMAT),
    policy_refs: z.array(z.string().regex(CAPABILITY_POLICY_REF_FORMAT)).max(10)
  })
  .strict()
  .refine((p) => p.prior_state !== p.new_state, { message: "prior_state og new_state er like", path: ["new_state"] });
export type CapabilityStateChangedPayload = z.infer<typeof CapabilityStateChangedPayloadSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Visninger og lese-grensesnittet
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Tilstanden i skill- og versjonsraden som `entry_hash` binder til hver overgang: slug, origin og opprettelsestider, risiko- og AKTIVERINGSKLASSE (den avgjør om eieren må signere) og eval-suite-feltene. En konsument trenger dem for å verifisere en side av
 * kjeden uten databasen (`capabilityChainRowOfView` + `verifyCapabilityChain`); en endring av en av dem i skill- eller versjonsraden bryter hashen til alle overgangene til versjonen.
 */
export interface CapabilityBoundState {
  readonly slug: string;
  readonly origin: CapabilityOrigin;
  /** Skillens opprettelsestid (`YYYY-MM-DDTHH:MM:SS.ffffffZ`): nøyaktig teksten som er hashet. */
  readonly skill_created_at: string;
  readonly version_created_at: string;
  readonly risk_class: CapabilityClass;
  readonly activation_class: CapabilityActivationClass;
  readonly eval_suite_id: string | null;
  readonly eval_suite_digest: string | null;
  /**
   * Versjonsradens `spec_hash` SLIK DEN STÅR NÅ. Ikke hashet for seg: overgangens egen `spec_hash` er hashet (databasen setter den fra versjonsraden ved innsetting), og `verifyCapabilityChain` krever at de to er like, så en spesifikasjon
   * (tekst og hash) som er skrevet om i versjonsraden etterpå oppdages også uten databasen (SQL-verify gjør den samme sammenligningen).
   */
  readonly version_spec_hash: string;
}

/** En rad i den kjedede overgangsloggen slik leseren ser den. `seq` er per tenant og strengt økende uten hull; `prev_hash`/`entry_hash` lar en konsument verifisere kjeden (`verifyCapabilityChain`). */
export interface CapabilityTransitionView {
  readonly seq: string;
  readonly ev_capability_id: string;
  readonly version: string;
  readonly from_state: CapabilityState | null;
  readonly to_state: CapabilityState;
  readonly actor_kind: CapabilityActorKind;
  readonly actor_ref: string;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly spec_hash: string;
  readonly approval_ref: string | null;
  readonly idempotency_key: string;
  readonly evidence: { readonly kind: CapabilityEvidenceKind } & Readonly<Record<string, JsonValue>>;
  /** Tidspunktet databasen stemplet, ISO 8601 UTC med mikrosekunder (nøyaktig teksten som er hashet). */
  readonly at: string;
  /** Skill- og versjonstilstanden hashen binder (se `CapabilityBoundState`). */
  readonly bound: CapabilityBoundState;
  readonly prev_hash: string;
  readonly entry_hash: string;
}

export interface CapabilityVersionView {
  readonly version: string;
  readonly state: CapabilityState;
  readonly spec_hash: string;
  readonly activation_class: CapabilityActivationClass;
  readonly risk_class: CapabilityClass;
  readonly eval_suite_ref: { readonly suite_id: string; readonly digest: string } | null;
  /** Den kanoniske spesifikasjonen (uforanderlig). */
  readonly spec: Readonly<Record<string, JsonValue>>;
  /** `seq` og `entry_hash` for den siste overgangen i denne versjonens tilstandskjede (grunnlaget for `expected_prev_hash`). */
  readonly head_seq: string;
  readonly head_hash: string;
}

export interface CapabilitySkillView {
  readonly ev_capability_id: string;
  readonly slug: string;
  readonly origin: CapabilityOrigin;
  readonly created_at: string;
  readonly versions: readonly CapabilityVersionView[];
  /** Versjonen som er `ACTIVE` nå (høyst én), ellers null. */
  readonly active_version: string | null;
}

export interface CapabilitySkillSummary {
  readonly ev_capability_id: string;
  readonly slug: string;
  readonly origin: CapabilityOrigin;
  readonly active_version: string | null;
  /** Den virksomme versjonen: den aktive hvis det finnes en, ellers den høyeste versjonen. */
  readonly effective_version: string;
  readonly effective_state: CapabilityState;
}

export interface CapabilityStateView {
  readonly ev_capability_id: string;
  readonly version: string;
  readonly state: CapabilityState;
  readonly active_version: string | null;
}

export interface CapabilityListOptions {
  readonly state?: CapabilityState;
  readonly origin?: CapabilityOrigin;
  readonly limit?: number;
  /** Markør: `ev_capability_id` fra forrige side (`next_after`). */
  readonly after?: string;
}

export interface CapabilityListPage {
  readonly skills: readonly CapabilitySkillSummary[];
  readonly next_after: string | null;
}

export interface CapabilityTransitionPage {
  readonly entries: readonly CapabilityTransitionView[];
  /** `seq` konsumenten sender som `afterSeq` neste gang (siste `seq` i denne siden, ellers uendret). */
  readonly next_seq: string;
  /** Kjedens hode akkurat nå (`null` = ingen rader). Sammenlign med forrige hode for å se tilbakerulling eller fork. */
  readonly head: { readonly seq: string; readonly entry_hash: string } | null;
  readonly has_more: boolean;
}

export const CapabilityReviewRequestSchema = z
  .object({
    tenant_id: TenantIdSchema,
    ev_capability_id: CapabilityIdSchema,
    version: CapabilityVersionSchema.optional(),
    requested_by: z.object({ kind: z.enum(CAPABILITY_REVIEW_REQUESTERS), ref: CapabilityActorRefSchema }).strict(),
    reason_code: z.enum(CAPABILITY_REVIEW_REASONS),
    evidence_ref: CapabilityRefSchema.optional(),
    source: CapabilitySourceSchema,
    task_id: CapabilityTraceRefSchema.optional(),
    session_id: CapabilityTraceRefSchema.optional(),
    idempotency_key: CapabilityRefSchema
  })
  .strict();
export type CapabilityReviewRequest = z.infer<typeof CapabilityReviewRequestSchema>;

export interface CapabilityReviewResult {
  /** `true` = en ny forespørsel ble lagt; `false` = samme idempotensnøkkel fantes allerede (ingenting nytt). */
  readonly inserted: boolean;
  readonly request_id: string;
}

/**
 * LESE-grensesnittet (HF6 CI-3, gateway-hook, kontrollsenter). INGEN metode her kan endre en tilstand: `requestReview` legger bare en forespørsel i en egen, append-only tabell, og kan aldri føre til en overgang uten at
 * eieren/pipelinen selv gjør den via skrive-API-et i modulen (som ikke er en del av dette grensesnittet). Listen av metoder er LUKKET (pinnet av `wpev18-tripwires`).
 */
export interface CapabilityRegistryReader {
  get(tenantId: string, evCapabilityId: string): Promise<CapabilitySkillView | null>;
  list(tenantId: string, options?: CapabilityListOptions): Promise<CapabilityListPage>;
  /** Tilstanden til en versjon; uten `version` den virksomme versjonen (den aktive, ellers den høyeste). `null` = ukjent skill/versjon. */
  stateOf(tenantId: string, evCapabilityId: string, version?: string): Promise<CapabilityStateView | null>;
  /** Kjedens hode for tenanten (`null` = tom). */
  head(tenantId: string): Promise<{ readonly seq: string; readonly entry_hash: string } | null>;
  /** Den monotone, kjedede strømmen: alle overganger med `seq` > `afterSeq` i stigende rekkefølge (høyst `limit`, aldri over `CAPABILITY_PAGE_MAX`). */
  transitionsSince(tenantId: string, afterSeq: string, limit?: number): Promise<CapabilityTransitionPage>;
  requestReview(request: CapabilityReviewRequest): Promise<CapabilityReviewResult>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kjede-hashen (speilet i SQL `capability_registry_entry_hash`, migrasjon 284)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Første rads `prev_hash` i en tenants kjede. */
export const CAPABILITY_CHAIN_GENESIS = "0".repeat(64);
/** Feltskille (US, 0x1f). Alle felt unntatt `evidence` har låste alfabeter uten kontrolltegn, og `evidence` er kanonisk JSON (kontrolltegn står som escape-sekvenser), så skillet kan aldri forekomme i et felt. */
const FIELD_SEPARATOR = String.fromCharCode(0x1f);

export interface CapabilityChainRow {
  readonly prev_hash: string;
  readonly tenant_id: string;
  readonly seq: string;
  readonly ev_capability_id: string;
  readonly version: string;
  readonly from_state: string | null;
  readonly to_state: string;
  readonly actor_kind: string;
  readonly actor_ref: string;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly spec_hash: string;
  readonly approval_ref: string | null;
  readonly idempotency_key: string;
  /** Kanonisk JSON-tekst (nøyaktig det som er lagret). */
  readonly evidence: string;
  /** `YYYY-MM-DDTHH:MM:SS.ffffffZ` (UTC): nøyaktig teksten databasen hashet. */
  readonly at_text: string;
  /** Tilstanden i skill- og versjonsraden på overgangstidspunktet (hashet sammen med raden; aktiveringsklassen avgjør hvem som må signere). */
  readonly bound: CapabilityBoundState;
}

/**
 * SHA-256 over feltene i fast rekkefølge, skilt med US; manglende valgfrie felt står som tom streng. Speiler SQL `capability_registry_entry_hash` byte for byte: radens egne felt, så tilstanden i skill- og versjonsraden (slug, origin,
 * skillens og versjonens opprettelsestid, risiko- og aktiveringsklasse, eval-suite-id og -digest).
 */
export function capabilityChainHash(row: CapabilityChainRow): string {
  const b = row.bound;
  const text = [
    row.prev_hash, row.tenant_id, row.seq, row.ev_capability_id, row.version, row.from_state ?? "", row.to_state, row.actor_kind, row.actor_ref, row.source, row.task_id ?? "", row.session_id ?? "",
    row.spec_hash, row.approval_ref ?? "", row.idempotency_key, row.evidence, row.at_text,
    b.slug, b.origin, b.skill_created_at, b.version_created_at, b.risk_class, b.activation_class, b.eval_suite_id ?? "", b.eval_suite_digest ?? ""
  ].join(FIELD_SEPARATOR);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Overgangsvisningen (`transitionsSince`) som en kjederad, så en konsument kan verifisere en side uten databasen: `evidence` kanoniseres på nytt (nøkler sortert), og for rader skrevet av registeret er det nøyaktig teksten som er hashet. En rad
 * en rå skriver har lagret som ikke-kanonisk (gyldig) JSON gir et falskt brudd her, mens SQL- og TypeScript-verifiseringen i modulen (som leser teksten) er enige.
 */
export function capabilityChainRowOfView(tenantId: string, view: CapabilityTransitionView): CapabilityChainRow & { readonly entry_hash: string } {
  return {
    prev_hash: view.prev_hash, tenant_id: tenantId, seq: view.seq, ev_capability_id: view.ev_capability_id, version: view.version, from_state: view.from_state, to_state: view.to_state, actor_kind: view.actor_kind,
    actor_ref: view.actor_ref, source: view.source, task_id: view.task_id, session_id: view.session_id, spec_hash: view.spec_hash, approval_ref: view.approval_ref, idempotency_key: view.idempotency_key,
    evidence: canonicalStringify(view.evidence as unknown as JsonValue), at_text: view.at, bound: view.bound, entry_hash: view.entry_hash
  };
}

export interface CapabilityChainVerification {
  readonly ok: boolean;
  readonly count: number;
  /** Første ødelagte `seq` (feil `prev_hash`, feil hash, hull eller feil tenant), ellers null. */
  readonly broken_seq: string | null;
  /** `entry_hash` for siste verifiserte rad (eller startpunktet hvis ingen rader). */
  readonly head_hash: string;
}

/**
 * Verifiserer en rekke (hele kjeden eller en side fra `transitionsSince`) uavhengig av databasen. `startPrevHash` er hashen konsumenten holdt for raden FØR den første (genesis for hele kjeden); `startSeq` er `seq` for
 * første rad (1 for hele kjeden). Alle rader må tilhøre `tenantId` (en rad fra en annen tenant er et brudd), og versjonsradens `spec_hash` må være lik overgangens (`CapabilityBoundState.version_spec_hash`).
 */
export function verifyCapabilityChain(
  tenantId: string,
  rows: ReadonlyArray<CapabilityChainRow & { readonly entry_hash: string }>,
  start: { readonly prev_hash: string; readonly seq: bigint } = { prev_hash: CAPABILITY_CHAIN_GENESIS, seq: 1n }
): CapabilityChainVerification {
  let prev = start.prev_hash;
  let expectedSeq = start.seq;
  for (const row of rows) {
    const { entry_hash, ...rest } = row;
    if (row.tenant_id !== tenantId || row.seq !== String(expectedSeq) || row.prev_hash !== prev || row.bound.version_spec_hash !== row.spec_hash || capabilityChainHash(rest) !== entry_hash) {
      return { ok: false, count: rows.length, broken_seq: row.seq, head_hash: prev };
    }
    prev = entry_hash;
    expectedSeq += 1n;
  }
  return { ok: true, count: rows.length, broken_seq: null, head_hash: prev };
}
