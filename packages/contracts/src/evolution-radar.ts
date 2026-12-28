import { z } from "zod";

/**
 * WP-EV3 (HF2 EV-3): kontrakter for radaren (lager, adaptere, primærkilde-verifikasjon, mulighetskø, sikkerhetssluk og lese-port). DORMANT bak `JARVIS_EV_RADAR_PERSIST`.
 *
 * Alt radarinnhold er UNTRUSTED_RESEARCH: data, aldri instruksjoner, aldri autorisasjon og aldri evidens av seg selv. Ingen type her gir verktøyautoritet; ingenting her foreslår eller utfører en endring
 * (D-397: selvendring er frosset). Kontraktene bærer ingen leverandør: adapterne er per FORMAT.
 */

/** Radartypene. ENESTE definisjon: sikkerhetssonen (`@jarvis/self-modification`, `radar.ts`) re-eksporterer den, så det finnes ingen parallell liste. */
export const RADAR_KINDS = ["model", "api", "integration", "dependency", "security", "hardware"] as const;
export type RadarKind = (typeof RADAR_KINDS)[number];

/** Kildeformatet (ikke leverandøren). `text` er standard og dagens oppførsel. */
export const RADAR_FORMATS = ["text", "atom", "osv_json", "registry_json"] as const;
export type RadarFormat = (typeof RADAR_FORMATS)[number];

export const RADAR_OPPORTUNITY_TYPES = ["model_candidate", "api_deprecation", "integration_option", "dependency_update", "security_advisory", "hardware_option"] as const;
export type RadarOpportunityType = (typeof RADAR_OPPORTUNITY_TYPES)[number];

/** LUKKEDE neste-steg-koder. Dette er DATA (hva et menneske bør gjøre videre), aldri en handling: ingen kode i radaren utfører noe av dem. */
export const RADAR_NEXT_STEPS = [
  "evaluate_in_model_lab",
  "review_api_change",
  "run_core_vs_adapter_gate",
  "verify_with_primary_source",
  "plan_dependency_update",
  "assess_security_exposure",
  "assess_hardware_need"
] as const;
export type RadarNextStep = (typeof RADAR_NEXT_STEPS)[number];

export const RADAR_PRIMARY_STATUSES = ["verified", "unverified", "mismatch", "not_applicable"] as const;
export type RadarPrimaryStatus = (typeof RADAR_PRIMARY_STATUSES)[number];

export const RADAR_TRUST_LEVELS = ["untrusted", "quarantined"] as const;
export type RadarTrust = (typeof RADAR_TRUST_LEVELS)[number];

/** Merkelappen alt radarinnhold bærer. Aldri noe annet. */
export const RADAR_UNTRUSTED_TAG = "UNTRUSTED_RESEARCH" as const;

export const RADAR_SEVERITIES = ["unknown", "low", "medium", "high", "critical"] as const;
export type RadarSeverity = (typeof RADAR_SEVERITIES)[number];

export const RADAR_OPPORTUNITY_STATUSES = ["open", "dismissed", "superseded"] as const;
export type RadarOpportunityStatus = (typeof RADAR_OPPORTUNITY_STATUSES)[number];

/** Årsakene til karantene/sikkerhetshendelse. Lukket liste: kun koder går til revisjon og sluk. */
export const RADAR_QUARANTINE_CAUSES = ["injection_pattern", "primary_mismatch", "secret_detected"] as const;
export type RadarQuarantineCause = (typeof RADAR_QUARANTINE_CAUSES)[number];

/** Eldre rader enn dette slettes i samme daglige sveip. */
export const RADAR_RETENTION_DAYS = 180;
export const RADAR_TITLE_MAX_CHARS = 300;
export const RADAR_SUMMARY_MAX_CHARS = 2_000;
export const RADAR_SOURCE_NAME_MAX_CHARS = 100;
export const RADAR_URL_MAX_CHARS = 500;
/** Høyst så mange funn per rad; funn er korte koder, aldri innhold. */
export const RADAR_MAX_FINDINGS = 16;
export const RADAR_FINDING_PATTERN = /^[a-z0-9_.:-]{1,80}$/;

/** Konservative mønstre for strukturerte fakta. En verdi som ikke passer, forkastes (aldri «ryddet»). */
export const RADAR_ECOSYSTEM_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,39}$/;
export const RADAR_PACKAGE_PATTERN = /^[A-Za-z0-9@_][A-Za-z0-9._~@/:+-]{0,213}$/;
export const RADAR_VERSION_PATTERN = /^v?[0-9][0-9A-Za-z.+_~:-]{0,62}$/;
export const RADAR_ADVISORY_ID_PATTERN = /^[A-Z][A-Za-z0-9]{1,15}-[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;

/** Strukturerte fakta: LUKKEDE nøkler. Ingen fritekst, ingen URL-er. */
export const RadarFactsSchema = z
  .object({
    ecosystem: z.string().regex(RADAR_ECOSYSTEM_PATTERN).optional(),
    package: z.string().regex(RADAR_PACKAGE_PATTERN).optional(),
    version: z.string().regex(RADAR_VERSION_PATTERN).optional(),
    advisory_id: z.string().regex(RADAR_ADVISORY_ID_PATTERN).optional(),
    severity: z.enum(RADAR_SEVERITIES).optional(),
    published: z.string().datetime().optional()
  })
  .strict();
export type RadarFacts = z.infer<typeof RadarFactsSchema>;

/**
 * Faktorene til «Improvement Opportunity Score» (plan kap. 10). Alle 0-1; høy gevinst og lav risiko gir høy score. Rangering, aldri autorisasjon.
 * ENESTE definisjon: `radar.ts` i sonen re-eksporterer den under samme navn.
 */
export const OpportunityInputSchema = z
  .object({
    quality_gain: z.number().min(0).max(1),
    cost_reduction: z.number().min(0).max(1),
    reliability_gain: z.number().min(0).max(1),
    security_urgency: z.number().min(0).max(1),
    business_value: z.number().min(0).max(1),
    complexity: z.number().min(0).max(1),
    reversibility: z.number().min(0).max(1),
    blast_radius: z.number().min(0).max(1),
    credential_or_external_dependency: z.number().min(0).max(1),
    evidence_quality: z.number().min(0).max(1)
  })
  .strict();
export type OpportunityInput = z.infer<typeof OpportunityInputSchema>;

/** Et lagret radarelement med full proveniens. En karantenerad har ALDRI tittel, sammendrag eller fakta (bare digest og funn). */
export const RadarStoredItemSchema = z
  .object({
    item_id: z.string().min(1).max(80),
    tenant_id: z.string().min(1).max(64),
    source_name: z.string().min(1).max(RADAR_SOURCE_NAME_MAX_CHARS),
    source_url: z.string().url().max(RADAR_URL_MAX_CHARS),
    radar_kind: z.enum(RADAR_KINDS),
    source_format: z.enum(RADAR_FORMATS),
    adapter_id: z.string().min(1).max(60),
    adapter_version: z.string().min(1).max(20),
    fetched_at: z.string().datetime(),
    content_digest: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().min(0),
    tag: z.literal(RADAR_UNTRUSTED_TAG),
    trust: z.enum(RADAR_TRUST_LEVELS),
    findings: z.array(z.string().regex(RADAR_FINDING_PATTERN)).max(RADAR_MAX_FINDINGS),
    title: z.string().min(1).max(RADAR_TITLE_MAX_CHARS).nullable(),
    summary: z.string().max(RADAR_SUMMARY_MAX_CHARS).nullable(),
    facts: RadarFactsSchema
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.trust === "quarantined") {
      if (item.title !== null || item.summary !== null || Object.keys(item.facts).length > 0) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "quarantine_metadata_only" });
      if (item.findings.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "quarantine_without_finding" });
    } else if (item.title === null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "untrusted_without_title" });
  });
export type RadarStoredItem = z.infer<typeof RadarStoredItemSchema>;

/** En åpen/avsluttet mulighet. Kun koder, tall og id-er: aldri kildeinnhold. */
export const RadarOpportunitySchema = z
  .object({
    opportunity_id: z.string().min(1).max(80),
    tenant_id: z.string().min(1).max(64),
    item_id: z.string().min(1).max(80),
    opportunity_type: z.enum(RADAR_OPPORTUNITY_TYPES),
    next_step: z.enum(RADAR_NEXT_STEPS),
    factors: OpportunityInputSchema,
    score: z.number().min(0).max(100),
    primary_status: z.enum(RADAR_PRIMARY_STATUSES),
    /** Sann KUN når `primary_status` er `verified`. Er likevel aldri en tillatelse til noe. */
    evidence_ready: z.boolean(),
    class_hint: z.string().regex(/^E[0-3]$/),
    status: z.enum(RADAR_OPPORTUNITY_STATUSES),
    created_at: z.string().datetime()
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.evidence_ready && o.primary_status !== "verified") ctx.addIssue({ code: z.ZodIssueCode.custom, message: "evidence_without_verification" });
  });
export type RadarOpportunity = z.infer<typeof RadarOpportunitySchema>;

/** Hva en adapter får: kun tekst som allerede er hentet. En adapter gjør ALDRI nettverk, filsystem eller klokke. */
export interface RadarAdapterInput {
  readonly body: string;
  /** Navnet eieren har gitt kilden (brukes som reservetittel). */
  readonly sourceName: string;
}

export type RadarParseError = "too_large" | "too_deep" | "malformed" | "dtd_forbidden" | "wrong_shape";

/** Et uttrekk fra ett element. `title`/`summary`/`scan` er RÅ, ubetrodd tekst som MÅ gjennom sikkerhetssonen før noe annet skjer; `facts` er allerede mønstervaliderte. */
export interface RadarAdapterEntry {
  /** Stabil identitet innen kilden (en nyere vurdering av samme nøkkel gjør den eldre muligheten `superseded`). Rå og ubetrodd: kun et digest av den lagres. */
  readonly key: string;
  readonly title: string;
  readonly summary: string;
  readonly facts: RadarFacts;
  /** Alle andre uttrukne strenger (for mønsterskanning i sonen). */
  readonly scan: readonly string[];
  /** Feltene FØR kutt: KUN til innholdsdigesten, så en endring forbi et tak oppdages. Skannes og lagres aldri. */
  readonly uncut: readonly string[];
}

export interface RadarAdapterResult {
  /** `null` = lest. Ellers forkastes HELE dokumentet (aldri delvis tolkning av ødelagt inndata). */
  readonly error: RadarParseError | null;
  readonly entries: readonly RadarAdapterEntry[];
  /** Påstander dokumentet fastslår utover elementene (f.eks. alle versjoner i et pakkeregister). Brukes KUN til primærkilde-verifikasjon, aldri lagret. */
  readonly claims: readonly RadarFacts[];
  /** Grensene kuttet noe (lange tekster, lister eller elementer). */
  readonly truncated: boolean;
  /** Akkurat det en grense utelot av varselpåstander (varsel, og pakken når bare den ble kuttet): for disse kan verken fravær eller avvik tolkes som motsigelse. Aldri bevis. */
  readonly unread: readonly RadarFacts[];
  /** `unread` nådde sitt eget tak: lista er selv ufullstendig. */
  readonly unreadOverflow: boolean;
  /** Elementer/oppføringer som ikke ble lest fordi en grense ble nådd (kutt av lange felt teller ikke). Rapporten kan da aldri si «OK». */
  readonly dropped: number;
  /** Varsel-ID-er (mønstervaliderte) kilden har merket tilbaketrukket: gir `superseded`, aldri en ny mulighet. */
  readonly withdrawn: readonly string[];
}

/** Ren parser per FORMAT. Aldri nettverk, aldri eval, aldri DTD/egne entiteter. */
export interface RadarSourceAdapter {
  readonly id: string;
  readonly version: string;
  readonly format: RadarFormat;
  parse(input: RadarAdapterInput): RadarAdapterResult;
}

/** Påstander fra en primærkilde for ett økosystem, fra SAMME sveip. */
export interface RadarPrimaryEvidence {
  readonly ecosystem: string;
  readonly claims: readonly RadarFacts[];
  /** Beviset er ufullstendig på en ukjent måte: ingenting kan regnes som motsagt ved fravær. Kjente utelatelser står i `withheld`. */
  readonly truncated: boolean;
  /** Fakta fra elementer holdt i karantene og fakta en grense utelot: kun for at fravær eller avvik for AKKURAT det faktumet (varsel + pakke, eller hele varselet uten pakke) aldri regnes som motsigelse. Aldri bevis. */
  readonly withheld?: readonly RadarFacts[];
  /** Lista over det utelatte nådde taket, så hva som holdes tilbake er ukjent: verken fravær eller avvik regnes som motsigelse i økosystemet. */
  readonly unreadOverflow?: boolean;
}

export interface RadarVerificationSubject {
  /** Elementet kommer fra en kilde merket `primary_for` elementets eget økosystem. */
  readonly fromPrimary: boolean;
  readonly facts: RadarFacts;
}

/** Ren funksjon: ingen ekstra nettverk, ingen modell. */
export interface PrimarySourceVerifier {
  verify(subject: RadarVerificationSubject, evidence: readonly RadarPrimaryEvidence[]): RadarPrimaryStatus;
}

/** Hva sluket får: koder og id-er, aldri innhold. */
export interface RadarSecurityEvent {
  readonly cause: RadarQuarantineCause;
  readonly source_name: string;
  readonly findings: readonly string[];
  /** `null` når hendelsen ikke peker på en ny rad (f.eks. et element som ikke ble lagret på grunn av et hemmelighetstreff). */
  readonly item_id: string | null;
}

/** Sikkerhetsmottaker (MC13a-adapter hører til en senere pakke). Feil her stopper aldri sveipet og skjuler aldri karantenen. */
export interface RadarSecuritySink {
  record(event: RadarSecurityEvent): void | Promise<void>;
}

export interface RadarCounts {
  readonly items: number;
  readonly quarantined: number;
  readonly open_by_type: Readonly<Partial<Record<RadarOpportunityType, number>>>;
}

/** Lese-port (for EV5): tellinger og åpne muligheter (koder og tall). Gir aldri kildeinnhold. */
export interface RadarReader {
  counts(tenantId: string): Promise<RadarCounts>;
  openOpportunities(tenantId: string, limit: number): Promise<readonly RadarOpportunity[]>;
}
