/**
 * WP-MC6b (HF3 §7, §13.3): AI-GRENSEN. REN logikk (ingen I/O, ingen leverandør-SDK): egress-porten som avgjør om data kan forlate maskinen til en ekstern modell-/AI-leverandør, FØR nyttelasten sendes.
 *
 * To sannhetskilder må begge tillate (HF3 §7.3): det plattformglobale registeret (`model_provider_registry` + `subprocessors`) og organisasjonens egen policy (`org_model_policies`). For persondata (S2/S3) kreves i tillegg godkjent
 * verifisering: registeret `VERIFIED` (ikke utløpt), alle registrerte underdatabehandlere `VERIFIED`, og organisasjonens egen provider-verifisering (`provider_verifications`, WP-MC6a, funksjonen `ai_data_egress`) godkjent.
 *
 * Porten kan BARE gjøre noe strengere: eksisterende sensitivitets- og betalingsporter (`isSensitivityEligible`, `evaluateSpeechRouting`) står uendret, og porten legges i tillegg.
 *
 * Flagget `JARVIS_MC_AI_EGRESS`: `off` (standard) = ingen port; `observe` = beregner og logger «ville nektet» uten å blokkere; `enforce` = nekter før nyttelasten sendes. En feil i porten i `enforce` er NEKT (fail closed).
 *
 * MAPPING (låst; endring krever egen beslutning): HF3 S0-S3 mot `DataSensitivity`. `PUBLIC_OR_LOW_SENSITIVITY` blander S0 (publisert) og S1 (intern), og klassifisereren kan ikke skille dem - den regnes derfor som S1 (strengest). S0 har ingen produsent i dag.
 *   PUBLIC_OR_LOW_SENSITIVITY -> S1, PRIVATE -> S2, BUSINESS_CONFIDENTIAL -> S2, SECRET_RESTRICTED -> S3, udeklarert -> S2.
 * KRAV per klasse for eksterne: S0 registeret/org-policyen må tillate; S1 krever i tillegg at leverandøren er godkjent i registeret («godkjent provider»); S2 krever i tillegg godkjente underdatabehandlere og organisasjonens egen
 * verifisering (DPA/vilkår/region/lagring); S3 går aldri ut.
 */
import { z } from "zod";
import { DataSensitivitySchema, type DataSensitivity } from "./model.ts";
import { providerVerificationBlocks, PROVIDER_SLUG_RE, type ProviderBlockReason, type ProviderVerificationRow } from "./connections.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const MC_AI_EGRESS_ENV = "JARVIS_MC_AI_EGRESS";
export const AI_EGRESS_MODES = ["off", "observe", "enforce"] as const;
export type AiEgressMode = (typeof AI_EGRESS_MODES)[number];
export type AiEgressActiveMode = Exclude<AiEgressMode, "off">;

/** EKSAKT streng (ingen trim, ingen store/små bokstaver). Usatt og tom streng = `off`. En ukjent verdi gir `off` her, men er en oppstartsfeil (`aiEgressConfigProblems`): en skrivefeil blir aldri en stille `off`. */
export function aiEgressMode(env: Env = process.env): AiEgressMode {
  const raw = env[MC_AI_EGRESS_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type AiEgressConfigProblem = "ai_egress_mode_invalid";

export function aiEgressConfigProblems(env: Env = process.env): readonly AiEgressConfigProblem[] {
  const raw = env[MC_AI_EGRESS_ENV];
  return raw === undefined || raw === "" || raw === "off" || raw === "observe" || raw === "enforce" ? [] : ["ai_egress_mode_invalid"];
}

/** Kastes ved en ugyldig flaggverdi. Meldingen bærer kun problemkoden, aldri verdien. */
export class AiEgressConfigError extends Error {
  constructor(readonly problems: readonly AiEgressConfigProblem[]) {
    super(`ai_egress_config_invalid: ${problems.join(",")}`);
    this.name = "AiEgressConfigError";
  }
}

export function assertAiEgressConfig(env: Env = process.env): void {
  const problems = aiEgressConfigProblems(env);
  if (problems.length > 0) throw new AiEgressConfigError(problems);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Dataklasser og tjenester
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const AI_DATA_CLASSES = ["S0", "S1", "S2", "S3"] as const;
export type AiDataClass = (typeof AI_DATA_CLASSES)[number];
export const AiDataClassSchema = z.enum(AI_DATA_CLASSES);

/** Låst mapping (se filhodet). En ny `DataSensitivity`-verdi gir typefeil her til den er plassert bevisst. */
export const AI_DATA_CLASS_BY_SENSITIVITY: Readonly<Record<DataSensitivity, AiDataClass>> = Object.freeze({
  PUBLIC_OR_LOW_SENSITIVITY: "S1",
  PRIVATE: "S2",
  BUSINESS_CONFIDENTIAL: "S2",
  SECRET_RESTRICTED: "S3"
});

/**
 * Modellnavn som slutter på `-cloud`/`:cloud` (også med et `@…`-digest etter) kjøres etter Ollama sin navnekonvensjon i leverandørens sky, også når tjeneren (og URL-en) er lokal. NOT VERIFIED mot leverandørdokumentasjon;
 * regnes derfor som eksternt (kun strengere).
 */
export function aiModelLooksRemote(model: unknown): boolean {
  return typeof model === "string" && /[-:]cloud(?:@\S*)?\s*$/i.test(model);
}

/** Udeklarert (eller ukjent) sensitivitet er persondata (S2), aldri offentlig. */
export function aiDataClassFor(sensitivity: unknown): AiDataClass {
  if (sensitivity === undefined || sensitivity === null) return "S2";
  const parsed = DataSensitivitySchema.safeParse(sensitivity);
  return parsed.success ? AI_DATA_CLASS_BY_SENSITIVITY[parsed.data] : "S3";
}

const dataClassRank = (value: AiDataClass): number => AI_DATA_CLASSES.indexOf(value);

/** Fra og med denne klassen må leverandøren være godkjent i registeret (`VERIFIED`, ikke utløpt). */
export const AI_EGRESS_APPROVAL_FROM: AiDataClass = "S1";
/** Fra og med denne klassen kreves i tillegg godkjente underdatabehandlere og organisasjonens egen verifisering (HF3 §13.3: S2/S3 personopplysninger). */
export const AI_EGRESS_VERIFICATION_FROM: AiDataClass = "S2";

export const AI_EGRESS_SERVICES = ["llm", "stt", "tts", "image", "video", "embedding"] as const;
export type AiEgressService = (typeof AI_EGRESS_SERVICES)[number];

export const AI_REGISTRY_LOCALITIES = ["local", "external"] as const;
export type AiRegistryLocality = (typeof AI_REGISTRY_LOCALITIES)[number];

export const AI_REGISTRY_VERIFICATION_STATUSES = ["NOT_VERIFIED", "VERIFIED", "EXPIRED", "REVOKED"] as const;
export type AiRegistryVerificationStatus = (typeof AI_REGISTRY_VERIFICATION_STATUSES)[number];

export const AI_ORG_POLICY_DECISIONS = ["allow", "deny"] as const;
export type AiOrgPolicyDecision = (typeof AI_ORG_POLICY_DECISIONS)[number];
/** `*` = standardraden for alle leverandører uten egen rad. */
export const AI_ORG_POLICY_WILDCARD = "*";
/** Underprodukter hos samme leverandør: org-nekt (eller tak) for hovedleverandøren gjelder også dem (kun strammere). */
export const AI_PROVIDER_PARENTS: Readonly<Record<string, string>> = Object.freeze({ openai_images: "openai", google_veo: "gemini", gemma_hosted: "gemini" });
export function aiProviderParent(providerId: string): string | null {
  return Object.hasOwn(AI_PROVIDER_PARENTS, providerId) ? (AI_PROVIDER_PARENTS[providerId] as string) : null;
}
/** Policytak en organisasjon kan sette. S3 finnes ikke som tak: S3 går aldri til en ekstern leverandør. */
export const AI_ORG_POLICY_MAX_CLASSES = ["S0", "S1", "S2"] as const;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fakta (rader lest fra databasen)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const AI_ENDPOINT_HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

export const AiProviderRegistryRowSchema = z.object({
  provider_id: z.string().regex(PROVIDER_SLUG_RE),
  service: z.enum(AI_EGRESS_SERVICES),
  registry_version: z.number().int().positive(),
  locality: z.enum(AI_REGISTRY_LOCALITIES),
  max_data_class: AiDataClassSchema,
  verification_status: z.enum(AI_REGISTRY_VERIFICATION_STATUSES),
  verification_expires_at: z.string().nullable(),
  enabled: z.boolean(),
  endpoint_hosts: z.array(z.string())
});
export type AiProviderRegistryRow = z.infer<typeof AiProviderRegistryRowSchema>;

export const AiSubprocessorRowSchema = z.object({
  subprocessor_id: z.string().regex(PROVIDER_SLUG_RE),
  provider_id: z.string().nullable(),
  verification_status: z.enum(AI_REGISTRY_VERIFICATION_STATUSES),
  verification_expires_at: z.string().nullable()
});
export type AiSubprocessorRow = z.infer<typeof AiSubprocessorRowSchema>;

export const AiOrgPolicyRowSchema = z.object({
  policy_version: z.number().int().positive(),
  provider_id: z.union([z.string().regex(PROVIDER_SLUG_RE), z.literal(AI_ORG_POLICY_WILDCARD)]),
  decision: z.enum(AI_ORG_POLICY_DECISIONS),
  max_data_class: z.enum(AI_ORG_POLICY_MAX_CLASSES).nullable()
});
export type AiOrgPolicyRow = z.infer<typeof AiOrgPolicyRowSchema>;

export interface AiEgressFacts {
  /** Gjeldende (høyeste) versjon for (provider, service); `null` = ikke registrert. */
  readonly registry: AiProviderRegistryRow | null;
  /** Gjeldende rad per underdatabehandler registrert for denne leverandøren. */
  readonly subprocessors: readonly AiSubprocessorRow[];
  /** Organisasjonens policyrader for leverandøren og `*` (alle versjoner eller bare de nyeste). */
  readonly org_policy: readonly AiOrgPolicyRow[];
  /** Organisasjonens `provider_verifications`-rader (WP-MC6a). */
  readonly verification_rows: readonly ProviderVerificationRow[];
}

/** Det et kall forteller porten om seg selv. Aldri innhold. */
export interface AiEgressCheck {
  readonly tenant_id: string;
  readonly provider_id: string;
  readonly service: AiEgressService;
  /** Lokaliteten slik kjøretiden kjenner leverandøren (kapabilitetsregister / taleprosessorens erklæring). */
  readonly locality: AiRegistryLocality;
  readonly sensitivity: DataSensitivity | undefined;
  /** Verten nyttelasten faktisk går til, når den kan overstyres av miljøet (Kimi/Hermes). */
  readonly endpoint_host?: string | undefined;
}

export type AiEgressDenialReason =
  | "restricted_never_external"
  | "provider_not_registered"
  | "locality_mismatch"
  | "provider_disabled"
  | "endpoint_not_registered"
  | "org_policy_deny"
  | "data_class_above_provider"
  | "data_class_above_org_policy"
  | "provider_terms_not_approved"
  | "subprocessor_not_approved"
  | "org_verification_missing"
  | "org_verification_not_started"
  | "org_verification_pending"
  | "org_verification_failed"
  | "org_verification_expired"
  | "egress_unavailable";

export type AiEgressDecision =
  | { readonly allowed: true; readonly data_class: AiDataClass }
  | { readonly allowed: false; readonly reason: AiEgressDenialReason; readonly data_class: AiDataClass };

/** Tak som tall: ingen begrensning ligger over den høyeste klassen. */
const classCap = (value: AiOrgPolicyRow["max_data_class"]): number => (value === null ? AI_DATA_CLASSES.length : dataClassRank(value));

/** `row` er strengere enn en tillatende rad `than`: den nekter, eller setter et lavere tak. */
const tightens = (row: AiOrgPolicyRow, than: AiOrgPolicyRow): boolean => than.decision === "allow" && (row.decision === "deny" || classCap(row.max_data_class) < classCap(than.max_data_class));

/**
 * Policyraden som gjelder: den nyeste for leverandøren, ellers den nyeste `*`-raden, ellers ingen. Unntak: en NYERE `*`-rad kan stramme inn en eldre tillatelse for leverandøren (nekte, eller sette et lavere tak), så «nekt alle» etter en tillatelse
 * virker. Den kan aldri løsne: et `deny` for leverandøren løftes kun av en nyere rad for akkurat den leverandøren.
 * Underprodukter (`AI_PROVIDER_PARENTS`): en innstramming for hovedleverandøren gjelder også dem, med mindre underproduktet har en NYERE egen rad. En `allow` uten tak for hovedleverandøren endrer ingenting.
 */
export function effectiveAiOrgPolicy(rows: readonly AiOrgPolicyRow[], providerId: string): { readonly row: AiOrgPolicyRow; readonly specific: boolean } | null {
  const newest = (key: string): AiOrgPolicyRow | undefined =>
    rows.filter((r) => r.provider_id === key).reduce<AiOrgPolicyRow | undefined>((best, r) => (best === undefined || r.policy_version > best.policy_version ? r : best), undefined);
  const specific = newest(providerId);
  const wildcard = newest(AI_ORG_POLICY_WILDCARD);
  const own = specific === undefined
    ? (wildcard === undefined ? null : { row: wildcard, specific: false })
    : wildcard !== undefined && wildcard.policy_version > specific.policy_version && tightens(wildcard, specific) ? { row: wildcard, specific: false } : { row: specific, specific: true };
  const parentId = aiProviderParent(providerId);
  const parent = parentId === null ? undefined : newest(parentId);
  const applies = parent !== undefined && (parent.decision === "deny" || parent.max_data_class !== null)
    && (specific === undefined || parent.policy_version > specific.policy_version) && (own === null || tightens(parent, own.row));
  return applies ? { row: parent, specific: true } : own;
}

const VERIFICATION_REASONS: Readonly<Record<ProviderBlockReason, AiEgressDenialReason>> = Object.freeze({
  no_verification: "org_verification_missing",
  not_started: "org_verification_not_started",
  pending: "org_verification_pending",
  failed: "org_verification_failed",
  expired: "org_verification_expired"
});

/** `VERIFIED` med en frist som er passert (eller ikke lar seg tolke) teller ikke. */
function approvalHolds(status: AiRegistryVerificationStatus, expiresAt: string | null, now: Date): boolean {
  if (status !== "VERIFIED") return false;
  if (expiresAt === null) return true;
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires > now.getTime();
}

/**
 * Den ENE avgjørelsen. Rekkefølgen er fast, og alt ukjent nekter. Lokale leverandører forlater ikke maskinen og nektes kun av en eksplisitt org-rad for akkurat den leverandøren (aldri av `*`, som ellers ville stengt de lokale
 * reservene når eieren stenger sky) eller en deaktivert registerrad. Registeret kan gjøre en leverandør ekstern (strengeste vinner), aldri lokal.
 */
export function evaluateAiEgress(check: AiEgressCheck, facts: AiEgressFacts, now: Date): AiEgressDecision {
  const data_class = aiDataClassFor(check.sensitivity);
  const deny = (reason: AiEgressDenialReason): AiEgressDecision => ({ allowed: false, reason, data_class });
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return deny("egress_unavailable");
  const registry = facts.registry !== null && facts.registry.provider_id === check.provider_id && facts.registry.service === check.service ? facts.registry : null;
  const local = check.locality === "local" && registry?.locality !== "external";
  const policy = effectiveAiOrgPolicy(facts.org_policy, check.provider_id);

  if (local) {
    if (registry !== null && !registry.enabled) return deny("provider_disabled");
    if (policy !== null && policy.specific && policy.row.decision === "deny") return deny("org_policy_deny");
    return { allowed: true, data_class };
  }

  if (data_class === "S3") return deny("restricted_never_external");
  if (registry === null) return deny("provider_not_registered");
  if (registry.locality !== "external") return deny("locality_mismatch");
  if (!registry.enabled) return deny("provider_disabled");
  if (check.endpoint_host !== undefined && !registry.endpoint_hosts.includes(check.endpoint_host.toLowerCase())) return deny("endpoint_not_registered");
  if (policy?.row.decision === "deny") return deny("org_policy_deny");
  if (dataClassRank(data_class) > dataClassRank(registry.max_data_class)) return deny("data_class_above_provider");
  if (policy !== null && policy.row.max_data_class !== null && dataClassRank(data_class) > dataClassRank(policy.row.max_data_class)) return deny("data_class_above_org_policy");

  if (dataClassRank(data_class) >= dataClassRank(AI_EGRESS_APPROVAL_FROM) && !approvalHolds(registry.verification_status, registry.verification_expires_at, now)) return deny("provider_terms_not_approved");
  if (dataClassRank(data_class) >= dataClassRank(AI_EGRESS_VERIFICATION_FROM)) {
    const subs = facts.subprocessors.filter((s) => s.provider_id === check.provider_id);
    if (subs.some((s) => !approvalHolds(s.verification_status, s.verification_expires_at, now))) return deny("subprocessor_not_approved");
    const org = providerVerificationBlocks(facts.verification_rows, { tenant_id: check.tenant_id, provider: check.provider_id, fn: "ai_data_egress", now });
    if (org.blocked) return deny(VERIFICATION_REASONS[org.reason]);
  }
  return { allowed: true, data_class };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Porten (grensesnittet komposisjonene sprer inn i ModelGateway, ToolGateway, jobbreléet og kodeagentens direkte vei)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Hvem og hva kallet gjelder, for revisjonen. Aldri innhold. */
export interface AiEgressSubject {
  readonly tenant_id: string;
  readonly person_id?: string | undefined;
  readonly session_id?: string | undefined;
  readonly device_id?: string | undefined;
  readonly task_id?: string | undefined;
  readonly trace_id?: string | undefined;
}

export type AiEgressSurface = "model_gateway" | "tool_gateway" | "job_relay" | "coding_agent" | "voice_authorize";

export interface AiEgressVerdict {
  /** `true` KUN i `enforce`: kalleren skal da ikke sende noe. I `observe` alltid `false`. */
  readonly block: boolean;
  readonly allowed: boolean;
  readonly reason?: AiEgressDenialReason | undefined;
  readonly data_class: AiDataClass;
}

export interface AiEgressPort {
  readonly mode: AiEgressActiveMode;
  /** Avgjørelsen uten revisjon (visning, forhåndsberegning). Kaster aldri. */
  evaluate(check: AiEgressCheck): Promise<AiEgressVerdict>;
  /** Avgjørelsen rett før nyttelasten sendes: en nekting (eller «ville nektet» i `observe`) revideres. Kaster aldri. */
  authorize(check: AiEgressCheck, subject: AiEgressSubject, context: { readonly surface: AiEgressSurface; readonly purpose?: string | undefined }): Promise<AiEgressVerdict>;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kallsteder utenfor ModelGateway
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Verktøyhandlinger som sender brukerinnhold til en ekstern AI-leverandør (lese-/listehandlinger sender ikke innhold og står ikke her). `provider_id` er tilkoblingens connector-id. */
export const AI_EGRESS_TOOL_ACTIONS: ReadonlyArray<{ readonly tool_id: string; readonly action: string; readonly provider_id: string; readonly service: AiEgressService }> = Object.freeze([
  Object.freeze({ tool_id: "openai_images", action: "generate_image", provider_id: "openai_images", service: "image" as const }),
  Object.freeze({ tool_id: "runway", action: "generate_video", provider_id: "runway", service: "video" as const }),
  Object.freeze({ tool_id: "kling", action: "generate_video", provider_id: "kling", service: "video" as const }),
  Object.freeze({ tool_id: "google_veo", action: "generate_video", provider_id: "google_veo", service: "video" as const }),
  Object.freeze({ tool_id: "higgsfield", action: "generate_video", provider_id: "higgsfield", service: "video" as const })
]);

export function aiEgressToolAction(toolId: string, action: string): { readonly provider_id: string; readonly service: AiEgressService } | null {
  const found = AI_EGRESS_TOOL_ACTIONS.find((a) => a.tool_id === toolId && a.action === action);
  return found === undefined ? null : { provider_id: found.provider_id, service: found.service };
}

/** Taleadapterens `processor_id` -> (leverandør, tjeneste). En ekstern adapter som mangler her regnes som uregistrert. */
export const AI_SPEECH_PROCESSORS: Readonly<Record<string, { readonly provider_id: string; readonly service: "stt" | "tts" }>> = Object.freeze({
  "openai-audio-transcriptions": Object.freeze({ provider_id: "openai", service: "stt" as const }),
  "openai-audio-speech": Object.freeze({ provider_id: "openai", service: "tts" as const }),
  "deepgram-listen": Object.freeze({ provider_id: "deepgram", service: "stt" as const }),
  "deepgram-listen-streaming": Object.freeze({ provider_id: "deepgram", service: "stt" as const }),
  "elevenlabs-text-to-speech": Object.freeze({ provider_id: "elevenlabs", service: "tts" as const })
});

/** Nøkkelen `<leverandør>:<tjeneste>` i Voice Gateway-blokken. */
export function aiSpeechKey(entry: { readonly provider_id: string; readonly service: string }): string {
  return `${entry.provider_id}:${entry.service}`;
}

/** Det Core forteller Voice Gateway om en bevist sesjon: modus og hvilke eksterne taletjenester som er tillatt for denne tenanten og dette minneområdet. */
export const AiVoiceEgressBlockSchema = z
  .object({
    mode: z.enum(["observe", "enforce"]),
    allowed: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,39}:(stt|tts)$/)).max(32)
  })
  .strict();
export type AiVoiceEgressBlock = z.infer<typeof AiVoiceEgressBlockSchema>;
