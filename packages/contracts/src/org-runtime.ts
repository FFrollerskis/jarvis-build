/**
 * WP-MC9 del a (HF3 MC-9, D-MC9): AGENT-RUNTIME PER ORGANISASJON OG MILJØ, kontraktdelen. REN logikk (ingen I/O, ingen leverandør, ingen SDK): flagget, konteksten ÉN org + ÉN miljø + ÉT kapabilitetssett, sveipregisterets radform og de lukkede kodene
 * for ekskludering og avslag. Selve avgjørelsen, planleggeren og sveipregisteret (data) ligger i `modules/core/src/org-runtime/`. Alt er DORMANT bak `JARVIS_MC_PER_ORG_FANOUT` (`off` standard: ingen runtime installeres og begge gjennomgangshjelperne
 * er rene gjennomganger, så oppførselen er byte-lik før denne pakken). Tilstand etter del a alene: BUILT_UNWIRED (del b kobler inn i api og worker).
 *
 * Hva pakken gjør og IKKE gjør (D-41 og D-64): egne org-er (`owner_controlled`) beholder dagens fan-out (eierens suverenitet); en EKSTERN org er default-deny i fan-out og tas bare med når registeret positivt sier at sveipet er trygt for den.
 * Registeret er Jarvis-kanonisk (`JARVIS_CANONICAL`); ingen ny leverandør, SDK eller tjeneste. Fail closed: en ukjent verdi eller kode gir aldri mer tilgang enn en kjent, og feilkoder bærer aldri innhold.
 * Se docs/runbooks/WPMC9_ORG_RUNTIME.md.
 */
import { z } from "zod";
import { CONNECTION_CONNECTOR_ID_RE } from "./connections.ts";
import { TENANT_ID_PATTERN } from "./org-session.ts";
import { SECRET_REF_ID_RE, VaultEnvironmentSchema, VaultJobClassSchema, parseVaultEnvironment } from "./vault-v2.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Flagg
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ÉN ny miljøvariabel for del a-c. Leses ÉN gang per prosess (wiring-modulen i del b; api og worker). */
export const MC_PER_ORG_FANOUT_ENV = "JARVIS_MC_PER_ORG_FANOUT";

export const PER_ORG_FANOUT_MODES = ["off", "observe", "enforce"] as const;
export type PerOrgFanoutMode = (typeof PER_ORG_FANOUT_MODES)[number];

/**
 * Modusen fra miljøet. EKSAKT streng (ingen trim, ingen store/små bokstaver): `observe` og `enforce` slår på; usatt og TOM streng (compose sender tom streng for en usatt variabel) er `off`. En ukjent verdi gir også `off` HER, men er en OPPSTARTSFEIL:
 * kalleren MÅ først sjekke `perOrgFanoutConfigProblems` (api og worker nekter å starte; kun koden i meldingen, aldri verdien). En skrivefeil blir aldri en stille `off` eller en stille `enforce`.
 */
export function perOrgFanoutMode(env: Env = process.env): PerOrgFanoutMode {
  const raw = env[MC_PER_ORG_FANOUT_ENV];
  return raw === "observe" || raw === "enforce" ? raw : "off";
}

export type PerOrgFanoutConfigProblem = "per_org_fanout_mode_invalid" | "per_org_fanout_environment_missing" | "per_org_fanout_environment_invalid";

/**
 * Konfigurasjonsfeil som skal stoppe oppstarten (api OG worker). AV (usatt, tom, `off`): ingen kontroll (default-oppførselen er uendret). PÅ (observe/enforce): `JARVIS_ENV` MÅ være et lukket miljø (`dev|staging|prod|recovery`), fordi konteksten
 * bærer miljøet og tilkoblingsoppslaget er miljøbundet (en `prod`-tilkobling styrer aldri en `dev`-prosess). Meldingene bærer aldri verdien.
 */
export function perOrgFanoutConfigProblems(env: Env = process.env): readonly PerOrgFanoutConfigProblem[] {
  const raw: unknown = env[MC_PER_ORG_FANOUT_ENV];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "observe" && raw !== "enforce") return ["per_org_fanout_mode_invalid"];
  const jarvisEnv = env["JARVIS_ENV"];
  if (jarvisEnv === undefined || jarvisEnv === "") return ["per_org_fanout_environment_missing"];
  return parseVaultEnvironment(jarvisEnv) === null ? ["per_org_fanout_environment_invalid"] : [];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede kodesett
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Hvorfor en tenant IKKE tas med i et sveip (en POLICY-ekskludering: aldri en feil og aldri en rad i `failures`). Lukket; kun i revisjon og signaler. Rekkefølgen her er også rekkefølgen avgjørelsen prøver dem i (se `decideSweepTarget`).
 *  - `external_tenant_in_owner_tenants`: en ekstern org står i prosessens owner_tenants (PCF-3-02, kjøretidsrevalidering): ekskluderes fra ALLE sveip.
 *  - `org_profile_missing`: en business-tenant uten organisasjonsprofil har UKJENT eierskap; de eksterne reglene gjelder og koden står på det som ekskluderes.
 *  - `external_org_owner_identity` / `external_org_owner_audience` / `external_org_model_egress_unsettled` / `external_org_shared_credential` / `external_org_no_own_connection`: de fem eksterne reglene.
 *  - `connection_not_usable`: en eierkontrollert org der registeret (MC6a) sier at sveipets connector ikke er brukbar (deny-wins).
 */
export const SWEEP_EXCLUSION_CODES = [
  "external_tenant_in_owner_tenants", "org_profile_missing", "external_org_owner_identity", "external_org_owner_audience", "external_org_model_egress_unsettled", "external_org_shared_credential", "external_org_no_own_connection", "connection_not_usable"
] as const;
export type SweepExclusionCode = (typeof SWEEP_EXCLUSION_CODES)[number];

export function isSweepExclusionCode(value: unknown): value is SweepExclusionCode {
  return typeof value === "string" && (SWEEP_EXCLUSION_CODES as readonly string[]).includes(value);
}

/**
 * Feilkoder (kastes som typet feil; ALDRI en ekskludering). `org_facts_unavailable` = org-fakta eller tilkoblingsfakta lot seg ikke lese (forbigående): i `enforce` kjøres aldri kroppen og feilen bokføres av sveipets eksisterende `catch` (D-442: dagen regnes ikke som fullført).
 * De øvrige er programmeringsfeil som feiler lukket.
 */
export const ORG_RUNTIME_ERROR_CODES = [
  "org_facts_unavailable", "org_runtime_nested_org", "org_runtime_context_invalid", "org_runtime_install_conflict", "org_runtime_unknown_sweep"
] as const;
export type OrgRuntimeErrorCode = (typeof ORG_RUNTIME_ERROR_CODES)[number];

export function isOrgRuntimeErrorCode(value: unknown): value is OrgRuntimeErrorCode {
  return typeof value === "string" && (ORG_RUNTIME_ERROR_CODES as readonly string[]).includes(value);
}

/** Revisjonstypene (i ORGENS egen tenant). `fanout_excluded` i `enforce`, `would_exclude` i `observe` (observe endrer aldri utfallet). */
export const ORG_RUNTIME_AUDIT_TYPES = ["org_runtime.fanout_excluded", "org_runtime.would_exclude"] as const;
export type OrgRuntimeAuditType = (typeof ORG_RUNTIME_AUDIT_TYPES)[number];

/** Signalene runtime kan sende til en senere sikkerhetshendelses-kanal (MC13a). Lukket. */
export const ORG_RUNTIME_SIGNAL_KINDS = ["external_tenant_in_owner_tenants"] as const;
export type OrgRuntimeSignalKind = (typeof ORG_RUNTIME_SIGNAL_KINDS)[number];

/**
 * Del b: kodene porten i `ToolGateway` kan avslå med (`enforce`) eller revidere som `would_deny` (`observe`). Lukket, og bevisst IKKE i `error-codes.ts`-registeret (som andre portkoder i gatewayen).
 *  - `org_runtime_scope_mismatch`: kallet gjøres inne i en orgs kjøretidskontekst, men med en identitet for en ANNEN tenant.
 *  - `org_runtime_external_owner_tenant`: identiteten tilhører en ekstern org som står i prosessens owner_tenants (PCF-3-02, gjenbrukt ved egress-grensen).
 *  - `org_runtime_unavailable`: eierskapet lot seg ikke lese (fail closed i `enforce`).
 */
export const ORG_RUNTIME_GATE_CODES = ["org_runtime_scope_mismatch", "org_runtime_external_owner_tenant", "org_runtime_unavailable"] as const;
export type OrgRuntimeGateCode = (typeof ORG_RUNTIME_GATE_CODES)[number];

/** Revisjonstypen porten skriver i `observe` (i identitetens tenant, `decision: ALLOW`, `reason` = koden `enforce` ville gitt). I `enforce` er revisjonen gatewayens `tool.denied` med samme kode. */
export const ORG_RUNTIME_GATE_AUDIT_TYPE = "org_runtime.would_deny";

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Sveipregisterets radform (dataene ligger i `modules/core/src/org-runtime/sweep-registry.ts`)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Jobbnavn = første strengargument i `new DailyScheduler(` i `apps/api/src/main.ts` (kebab-case). Brukes også som `job_id` i konteksten. */
export const SWEEP_JOB_NAME_RE = /^[a-z][a-z0-9-]{2,63}$/;
/** Eksportert funksjon i produksjonskode: `run<Noe>ForAllTenants`. */
export const SWEEP_FN_RE = /^run[A-Z][A-Za-z0-9]*ForAllTenants$/;

/** SAMME form som `job_id` i `ResolutionScopeSchema` (vault v2); en test låser at de to avgjør likt. */
export const ORG_RUNTIME_JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Hvilken tenant-katalog sveipet leser: `business` = `listBusinessTenantIds` (MC2-kroken gjelder), `all` = `listAllTenantIds` (personlige tenants er med). */
export const SWEEP_CATALOGS = ["business", "all"] as const;
export type SweepCatalog = (typeof SWEEP_CATALOGS)[number];

/** Hvilken identitet sveipet handler som: `owner` (eierens identitet med tenant satt til orgen), `system` (`person_id: "system"`), `none` (ingen verktøykall; kun database og lokale tjenester). */
export const SWEEP_IDENTITIES = ["system", "owner", "none"] as const;
export type SweepIdentity = (typeof SWEEP_IDENTITIES)[number];

/** Hvilke credentials sveipet bruker: `none`, `owner_global` (ETT globalt eier-tilkoblet credential, ikke tenant-parametrisert), `per_org` (orgens EGEN registrerte tilkobling; ingen sveip er det i dag). */
export const SWEEP_CREDENTIALS = ["none", "owner_global", "per_org"] as const;
export type SweepCredentials = (typeof SWEEP_CREDENTIALS)[number];

/** Hvem som mottar resultatet: `org_internal` (orgens egne rader) eller `owner` (en melding/brief/varsel til eieren). */
export const SWEEP_AUDIENCES = ["org_internal", "owner"] as const;
export type SweepAudience = (typeof SWEEP_AUDIENCES)[number];

/** Hvordan sveipet henger på en `DailyScheduler`: `direct` (blokken i `main.ts` kaller `run*ForAllTenants`) eller `indirect` (via en annen modul; `indirect_via` sier hvilken). */
export const SWEEP_SCHEDULER_LINKS = ["direct", "indirect"] as const;
export type SweepSchedulerLink = (typeof SWEEP_SCHEDULER_LINKS)[number];

/**
 * ÉN rad per fan-out-funksjon. Du klassifiserer en rad ved å lese sveipkoden og tjenesten den kaller; i tvil gjelder den STRENGESTE verdien (`owner_global`, `uses_model: true`, `audience: owner`). Formatet er bevisst enkelt og stabilt: det er kilden
 * systemregisteret senere skal lese (SYS-INT).
 *  - `retention`: sveipet håndhever oppbevaring/konsolidering; en ekskludering betyr at dataene IKKE konsolideres eller slettes etter policy for den orgen (revisjonsraden og runbooken sier det i klartekst).
 *  - `connector_ids`: connectorene (id-er fra connector-registeret) sveipet kaller med dette credentialet; tom hvis og bare hvis `credentials = none`.
 */
export const SweepFanoutSpecSchema = z
  .object({
    job_name: z.string().regex(SWEEP_JOB_NAME_RE),
    fn: z.string().regex(SWEEP_FN_RE),
    catalog: z.enum(SWEEP_CATALOGS),
    identity: z.enum(SWEEP_IDENTITIES),
    credentials: z.enum(SWEEP_CREDENTIALS),
    connector_ids: z.array(z.string().regex(CONNECTION_CONNECTOR_ID_RE)).max(16),
    uses_model: z.boolean(),
    audience: z.enum(SWEEP_AUDIENCES),
    retention: z.boolean(),
    scheduler_link: z.enum(SWEEP_SCHEDULER_LINKS),
    indirect_via: z.string().min(1).max(200).optional(),
    reason: z.string().min(1).max(600)
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (new Set(spec.connector_ids).size !== spec.connector_ids.length) ctx.addIssue({ code: "custom", path: ["connector_ids"], message: "connector_ids_not_unique" });
    if ((spec.credentials === "none") !== (spec.connector_ids.length === 0)) ctx.addIssue({ code: "custom", path: ["connector_ids"], message: "connector_ids_must_match_credentials" });
    if ((spec.scheduler_link === "indirect") !== (spec.indirect_via !== undefined)) ctx.addIssue({ code: "custom", path: ["indirect_via"], message: "indirect_via_must_match_scheduler_link" });
  });
export type SweepFanoutSpec = z.infer<typeof SweepFanoutSpecSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kontekst: ÉN org, ÉN miljø, ÉT kapabilitetssett
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Kapabilitetssettet en jobb har: hvilket sveip den er, hvilke connectorer og (valgfritt) hvilke hemmelighetsreferanser. Aldri en verdi. */
export const OrgRuntimeCapabilitySchema = z
  .object({
    sweep: z.string().regex(SWEEP_JOB_NAME_RE).optional(),
    connector_ids: z.array(z.string().regex(CONNECTION_CONNECTOR_ID_RE)).max(16),
    secret_ref_ids: z.array(z.string().regex(SECRET_REF_ID_RE)).max(32).optional()
  })
  .strict();
export type OrgRuntimeCapability = z.infer<typeof OrgRuntimeCapabilitySchema>;

/**
 * Konteksten en iterasjon kjører under: nøyaktig én tenant (orgen), prosessens miljø, jobbklassen og kapabilitetssettet. Samme felter som vault-scopet (`ResolutionScope`) pluss kapabiliteten, så de to kan føres sammen i del b/c uten omtolking. `.strict()`: en ukjent nøkkel
 * avvises (en kontekst kan aldri bære ekstra, utolkede felt).
 */
export const OrgRuntimeContextSchema = z
  .object({
    tenant_id: z.string().regex(TENANT_ID_PATTERN),
    environment: VaultEnvironmentSchema,
    job_class: VaultJobClassSchema,
    job_id: z.string().regex(ORG_RUNTIME_JOB_ID_RE).optional(),
    capability: OrgRuntimeCapabilitySchema
  })
  .strict();
export type OrgRuntimeContext = z.infer<typeof OrgRuntimeContextSchema>;
