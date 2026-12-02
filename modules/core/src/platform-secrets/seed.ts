import { PlatformRegistryError, registrationDifferences, type PlatformActorInput, type PlatformSecretRegistry } from "./registry.ts";
import type { PlatformBreakGlassPolicy, PlatformCategory, PlatformEnvironment, PlatformOwnerRole, PlatformRiskClass, PlatformRotationPolicy, PlatformStorage } from "./types.ts";
import { validateRegistration } from "./validate.ts";

/**
 * WP-MC5a (K5): DETERMINISTISK, IDEMPOTENT seed av METADATA for plattformens kjente credentials (infra-verktøyene, vertens rot-hemmeligheter fra `NEVER_IN_RUNTIME`, og de to NYE plattformidentitetene).
 * KJØRES ALDRI AUTOMATISK (ikke ved oppstart, migrering eller seed-steget i migrate): kun eierens kommando, med tørrkjøring som standard. Alle oppføringer registreres som `not_migrated` (ingen rotasjonsgrunnlag
 * før eieren har flyttet/rotert verdien) med riktig risikoklasse. Ingen verdi finnes her og ingen verdi leses noe sted: kun navn, referanser og klassifisering.
 *
 * Listen er avledet fra repoets egne kilder (kolonnen `source`) og VOKTET av drift-tester: hvert hemmelige navn i `NEVER_IN_RUNTIME` og hver infra-verktøy-credential er enten med her eller har en navngitt,
 * begrunnet utelatelse (`SEED_EXCLUSIONS`) - en ny plattformhemmelighet kan ikke legges til uten en bevisst beslutning. `legacy_runtime_exposure` er «isolasjonsgjelden»: hvilke tenant-runtime-tjenester som FORTSATT
 * får den gamle kopien i miljøet frem til infra-verktøyene flyttes til Platform Plane (MC9, DEFERRED) - testet mot service-env-manifestet så feltet ikke råtner.
 */
export interface PlatformSeedSpec {
  /** `<miljø>.<slug>` er id-en. */
  slug: string;
  category: PlatformCategory;
  display_name: string;
  purpose: string;
  owner_role: PlatformOwnerRole;
  storage: PlatformStorage;
  vault_path: string | null;
  vault_key: string | null;
  /** Navnet på miljøvariabelen verdien ligger i i dag (aldri verdien). `null` = en NY identitet uten gammel kopi. */
  legacy_ref: string | null;
  allowed_services: readonly string[];
  risk_class: PlatformRiskClass;
  rotation_policy: PlatformRotationPolicy;
  break_glass_policy: PlatformBreakGlassPolicy;
  /** Hvor repoet kjenner denne credentialen fra (proveniens for drift-vaktene; lagres ikke i registeret). */
  source: string;
  /** Hvem som FORTSATT får den gamle kopien i sitt miljø i dag: api og worker, bare api, eller ingen av dem. Verifisert mot `infra/local/service-env.mjs`. */
  legacy_runtime_exposure: "api_worker" | "api" | "none";
}

export const PLATFORM_SEED_SPECS: readonly PlatformSeedSpec[] = [
  // ---- infra-verktøyenes credentials (INFRA_GATED_TOOL_IDS): flyttes til platform-vault, verktøyene flyttes til Platform Plane i MC9 ----
  {
    slug: "cloudflare-api-token", category: "dns", display_name: "Cloudflare API-token (DNS og WAF)",
    purpose: "Styrer DNS-poster og WAF-regler via infra-verktøyet cloudflare. Høy risiko siden den kan endre hvor trafikken går.",
    owner_role: "platform_owner", storage: "platform_vault", vault_path: "/dns", vault_key: "CLOUDFLARE_API_TOKEN", legacy_ref: "JARVIS_CLOUDFLARE_API_TOKEN",
    allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none", source: "connector-registry.ts (cloudflare), cloudflare-tools.ts", legacy_runtime_exposure: "api"
  },
  {
    slug: "docker-host-access", category: "host", display_name: "Docker-tilgang på verten (socket)",
    purpose: "Kapabilitet og ikke en verdi, tilgang til docker-socket for infra-verktøyet docker. Tilsvarer root på verten.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "JARVIS_DOCKER_BIN",
    allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "event_driven", break_glass_policy: "none", source: "docker-transport.ts, docker-target-policy.ts", legacy_runtime_exposure: "api"
  },
  {
    slug: "gce-refresh-token", category: "host", display_name: "Google Cloud refresh-token (GCE)",
    purpose: "OAuth refresh-token for infra-verktøyet gce (start, stopp og endre servere). Levetiden følger leverandørens rotasjon og tilbakekalling.",
    owner_role: "platform_owner", storage: "platform_vault", vault_path: "/cloud", vault_key: "GOOGLE_CLOUD_REFRESH_TOKEN", legacy_ref: "JARVIS_GOOGLE_CLOUD_REFRESH_TOKEN",
    allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "provider_specific", break_glass_policy: "none", source: "gce-transport.ts, cloud-control-tools.ts", legacy_runtime_exposure: "api"
  },
  {
    slug: "github-token", category: "deploy", display_name: "GitHub-token (repoer og kodejobber)",
    purpose: "Token for github-verktøyet (repoer, grener, pull requests) og kodejobber. Foretrekk GitHub App med kortlevde installasjonstokener.",
    owner_role: "platform_owner", storage: "platform_vault", vault_path: "/deploy", vault_key: "GITHUB_TOKEN", legacy_ref: "JARVIS_GITHUB_TOKEN",
    allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none", source: "connector-registry.ts (github), github-token-provider.ts", legacy_runtime_exposure: "api_worker"
  },
  {
    slug: "github-app-private-key", category: "deploy", display_name: "GitHub App privatnøkkel",
    purpose: "Privatnøkkel som utsteder kortlevde installasjonstokener. Roteres ved å opprette en ny nøkkel hos GitHub og slette den gamle.",
    owner_role: "platform_owner", storage: "platform_vault", vault_path: "/deploy", vault_key: "GITHUB_APP_PRIVATE_KEY", legacy_ref: "JARVIS_GITHUB_APP_PRIVATE_KEY",
    allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "provider_specific", break_glass_policy: "none", source: "connector-registry.ts (github, optional_credential_refs), github-app-auth.ts", legacy_runtime_exposure: "none"
  },
  {
    slug: "postgres-ops-url", category: "db", display_name: "Tilkobling for databasedrift (postgres_ops)",
    purpose: "Tilkoblingsstreng med egen rolle for infra-verktøyet postgres_ops (vedlikehold og helse). Eget brukernavn og passord utenfor appens roller.",
    owner_role: "platform_owner", storage: "platform_vault", vault_path: "/db", vault_key: "POSTGRES_OPS_URL", legacy_ref: "JARVIS_POSTGRES_OPS_URL",
    allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none", source: "postgres-ops-tools.ts, postgres-ops-transport.ts", legacy_runtime_exposure: "api"
  },
  {
    slug: "vercel-token", category: "deploy", display_name: "Vercel-token (utrulling)",
    purpose: "Token for vercel-verktøyet (les utrullinger, miljø og prosjekter). Middels risiko siden det gir innsyn i produksjonsutrulling.",
    owner_role: "platform_owner", storage: "platform_vault", vault_path: "/deploy", vault_key: "VERCEL_TOKEN", legacy_ref: "JARVIS_VERCEL_TOKEN",
    allowed_services: ["platform-plane"], risk_class: "C", rotation_policy: "max_age", break_glass_policy: "none", source: "connector-registry.ts (vercel)", legacy_runtime_exposure: "api"
  },
  // ---- vertens rot-hemmeligheter (NEVER_IN_RUNTIME): ligger i host-miljøet, aldri i vaulten de beskytter ----
  {
    slug: "infisical-encryption-key", category: "identity", display_name: "Infisical hovednøkkel (kryptering)",
    purpose: "Krypteringsnøkkel for alle verdier i hvelvet. Tapt nøkkel betyr tapt hvelv, så rotasjon krever en testet prosedyre.",
    owner_role: "recovery_custodian", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "INFISICAL_ENCRYPTION_KEY",
    allowed_services: ["infisical"], risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "offline_escrow", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "infisical-auth-secret", category: "identity", display_name: "Infisical signeringshemmelighet",
    purpose: "Signerer innloggingstokener i Infisical. Rotasjon ugyldiggjør alle økter og maskintokener og følger en fast prosedyre.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "INFISICAL_AUTH_SECRET",
    allowed_services: ["infisical"], risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "runbook", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "infisical-db-password", category: "db", display_name: "Passord for Infisicals database",
    purpose: "Databasepassord som Infisical bruker mot sin egen database. Endres sammen med rollen i Postgres og i host-miljøet.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "INFISICAL_DB_PASSWORD",
    allowed_services: ["infisical", "postgres"], risk_class: "B", rotation_policy: "max_age", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME), bootstrap-databases.sql", legacy_runtime_exposure: "none"
  },
  {
    slug: "infisical-smtp-password", category: "monitoring", display_name: "Infisical SMTP-passord",
    purpose: "Passord for utgående e-post fra Infisical (varsler og invitasjoner). Kan avvikles hvis e-post ikke er konfigurert.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "INFISICAL_SMTP_PASSWORD",
    allowed_services: ["infisical"], risk_class: "B", rotation_policy: "max_age", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "langfuse-db-password", category: "db", display_name: "Passord for Langfuses database",
    purpose: "Databasepassord som Langfuse bruker mot sin egen database. Endres sammen med rollen i Postgres og i host-miljøet.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "LANGFUSE_DB_PASSWORD",
    allowed_services: ["langfuse", "postgres"], risk_class: "B", rotation_policy: "max_age", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME), bootstrap-databases.sql", legacy_runtime_exposure: "none"
  },
  {
    slug: "langfuse-nextauth-secret", category: "identity", display_name: "Langfuse økthemmelighet (NextAuth)",
    purpose: "Signerer økter i Langfuse. Rotasjon logger ut alle brukere og er ellers ufarlig.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "NEXTAUTH_SECRET",
    allowed_services: ["langfuse"], risk_class: "B", rotation_policy: "max_age", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "langfuse-salt", category: "identity", display_name: "Langfuse salt for API-nøkler",
    purpose: "Salt for hashing av API-nøkler i Langfuse. Endring ugyldiggjør eksisterende nøkler, så rotasjon følger en fast prosedyre.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "SALT",
    allowed_services: ["langfuse"], risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "runbook", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "langfuse-init-user-password", category: "identity", display_name: "Langfuse oppstartspassord (engangs)",
    purpose: "Passord for brukeren som opprettes ved første oppstart av Langfuse. Bør byttes og fjernes fra miljøet etter første innlogging.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "LANGFUSE_INIT_USER_PASSWORD",
    allowed_services: ["langfuse"], risk_class: "C", rotation_policy: "event_driven", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "langfuse-init-secret-key", category: "monitoring", display_name: "Langfuse oppstartsnøkkel (engangs)",
    purpose: "Hemmelig prosjektnøkkel som opprettes ved første oppstart av Langfuse. Bør erstattes av en egen nøkkel og fjernes fra miljøet.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "LANGFUSE_INIT_PROJECT_SECRET_KEY",
    allowed_services: ["langfuse"], risk_class: "C", rotation_policy: "event_driven", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "postgres-superuser-password", category: "db", display_name: "Postgres superbrukerpassord",
    purpose: "Rotpassord for databaseserveren. Skal være frakoblet eller sterkt begrenset og brukes bare til gjenoppretting og oppsett.",
    owner_role: "recovery_custodian", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "POSTGRES_PASSWORD",
    allowed_services: ["postgres"], risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "offline_escrow", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME)", legacy_runtime_exposure: "none"
  },
  {
    slug: "db-admin-password", category: "db", display_name: "Databaseadministrator for migrering",
    purpose: "Passord for administratorrollen som kjører migreringer og oppretter roller. Brukes av migrate-jobben og aldri av api eller worker.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: "JARVIS_DB_ADMIN_PASSWORD",
    allowed_services: ["migrate"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none", source: "infra/local/service-env.mjs (NEVER_IN_RUNTIME), migrate-main.ts", legacy_runtime_exposure: "none"
  },
  // ---- NYE plattformidentiteter innført av denne pakken (ingen gammel kopi) ----
  {
    slug: "infisical-platform-client-secret", category: "identity", display_name: "Plattformhvelvets maskinidentitet",
    purpose: "Klienthemmelighet for plattformens egen Infisical-identitet. Åpner plattformhvelvet og kan derfor ikke selv ligge i det.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: null,
    allowed_services: ["migrate", "platform-plane"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none", source: "WP-MC5a (INFISICAL_PLATFORM_CLIENT_SECRET)", legacy_runtime_exposure: "none"
  },
  {
    slug: "platform-db-password", category: "db", display_name: "Passord for plattformens databaserolle",
    purpose: "Passord for innloggingsrollen som er medlem av jarvis_platform og eier tilgangen til registeret. Minst 24 tegn og unikt.",
    owner_role: "platform_owner", storage: "host_env", vault_path: null, vault_key: null, legacy_ref: null,
    allowed_services: ["migrate", "platform-plane"], risk_class: "C", rotation_policy: "max_age", break_glass_policy: "none", source: "WP-MC5a (JARVIS_PLATFORM_DB_PASSWORD)", legacy_runtime_exposure: "none"
  }
];

/**
 * Bevisste utelatelser (drift-vaktene krever at ALLE hemmelige navn i `NEVER_IN_RUNTIME` og alle infra-verktøy-credentials er enten i `PLATFORM_SEED_SPECS` eller her, med en grunn):
 *   - `non_secret`: identifikator/adresse/port/navn, ikke en credential-verdi,
 *   - `tenant_plane`: hører til tenant-planet (MC5b) og kan etter D-MC-33 ikke være en plattformhemmelighet som api/worker er utestengt fra.
 */
export interface SeedExclusion {
  name: string;
  kind: "non_secret" | "tenant_plane";
  reason: string;
}

export const SEED_EXCLUSIONS: readonly SeedExclusion[] = [
  { name: "INFISICAL_SMTP_FROM_ADDRESS", kind: "non_secret", reason: "avsenderadresse, ikke en credential" },
  { name: "INFISICAL_SMTP_FROM_NAME", kind: "non_secret", reason: "avsendernavn, ikke en credential" },
  { name: "INFISICAL_SMTP_HOST", kind: "non_secret", reason: "vertsnavn, ikke en credential" },
  { name: "INFISICAL_SMTP_PORT", kind: "non_secret", reason: "portnummer, ikke en credential" },
  { name: "INFISICAL_SMTP_USERNAME", kind: "non_secret", reason: "brukernavn uten passord er en identifikator, ikke en hemmelighet (passordet er registrert)" },
  { name: "JARVIS_DB_ADMIN_USER", kind: "non_secret", reason: "rollenavn, ikke en credential (passordet er registrert)" },
  { name: "POSTGRES_USER", kind: "non_secret", reason: "rollenavn, ikke en credential (passordet er registrert)" },
  { name: "LANGFUSE_INIT_ORG_ID", kind: "non_secret", reason: "organisasjons-id, ikke en credential" },
  { name: "LANGFUSE_INIT_PROJECT_ID", kind: "non_secret", reason: "prosjekt-id, ikke en credential" },
  { name: "LANGFUSE_INIT_PROJECT_PUBLIC_KEY", kind: "non_secret", reason: "offentlig prosjektnøkkel (kun identifiserer prosjektet)" },
  { name: "LANGFUSE_INIT_USER_EMAIL", kind: "non_secret", reason: "e-postadresse, ikke en credential (passordet er registrert)" },
  { name: "LANGFUSE_INIT_USER_NAME", kind: "non_secret", reason: "visningsnavn, ikke en credential" },
  { name: "INFISICAL_CLIENT_SECRET", kind: "tenant_plane", reason: "maskinidentiteten api og worker bruker for å lese tenant-hvelvet (CORE_ENV); tenant-planets credential (MC5b) og aldri en plattformhemmelighet. Infisical-verktøyet får plattformidentiteten når det flyttes (MC9)" },
  { name: "LANGFUSE_SECRET_KEY", kind: "tenant_plane", reason: "sporings-nøkkelen api og worker bruker for å skrive spor (CORE_ENV); plattformens egen lese-nøkkel for langfuse-verktøyet opprettes separat når det flyttes (MC9)" }
];

/** `<miljø>.<slug>`. */
export const seedIdFor = (spec: Pick<PlatformSeedSpec, "slug">, environment: PlatformEnvironment): string => `${environment}.${spec.slug}`;

/** Registreringen for ÉN spec i ÉTT miljø (ingen status/rotasjonsgrunnlag: alt starter `not_migrated`). */
export function seedRegistrationFor(spec: PlatformSeedSpec, environment: PlatformEnvironment): Record<string, unknown> {
  return {
    platform_secret_id: seedIdFor(spec, environment), environment, category: spec.category, display_name: spec.display_name, purpose: spec.purpose, owner_role: spec.owner_role, storage: spec.storage,
    vault_path: spec.vault_path, vault_key: spec.vault_key, legacy_ref: spec.legacy_ref, allowed_services: [...spec.allowed_services], risk_class: spec.risk_class, rotation_policy: spec.rotation_policy,
    break_glass_policy: spec.break_glass_policy, status: "not_migrated"
  };
}

/** Hele settet for ett miljø, i FAST rekkefølge (sortert på id): samme inndata gir byte-lik utdata. */
export function platformSeedRegistrations(environment: PlatformEnvironment): Array<Record<string, unknown>> {
  return PLATFORM_SEED_SPECS.map((s) => seedRegistrationFor(s, environment)).sort((a, b) => String(a["platform_secret_id"]).localeCompare(String(b["platform_secret_id"])));
}

export interface SeedPlanEntry {
  platform_secret_id: string;
  /** `retired`: oppføringen er AVVIKLET (irreversibelt): den registreres ikke paa nytt med samme id (bruk en ny id; vault-referansen er frigjort). */
  action: "create" | "unchanged" | "conflict" | "retired";
  /** Kun for `conflict`: feltnavn som avviker (aldri verdier). */
  fields?: string[];
}

export interface SeedPlan {
  schema: "platform-seed-plan/v1";
  environment: PlatformEnvironment;
  entries: SeedPlanEntry[];
  counts: { create: number; unchanged: number; conflict: number; retired: number };
}

const countsOf = (entries: readonly SeedPlanEntry[]): SeedPlan["counts"] => ({
  create: entries.filter((e) => e.action === "create").length, unchanged: entries.filter((e) => e.action === "unchanged").length, conflict: entries.filter((e) => e.action === "conflict").length,
  retired: entries.filter((e) => e.action === "retired").length
});

/** TØRRKJØRING: leser registeret og sier hva en kjøring ville gjort. Skriver ingenting. */
export async function planPlatformSeed(registry: Pick<PlatformSecretRegistry, "get">, environment: PlatformEnvironment): Promise<SeedPlan> {
  const entries: SeedPlanEntry[] = [];
  for (const reg of platformSeedRegistrations(environment)) {
    const id = String(reg["platform_secret_id"]);
    const normalized = validateRegistration(reg);
    if (!normalized.ok) throw new PlatformRegistryError("validation_failed", { problems: normalized.problems });
    const existing = await registry.get(id);
    if (existing === null) entries.push({ platform_secret_id: id, action: "create" });
    else if (existing.status === "retired") entries.push({ platform_secret_id: id, action: "retired" });
    else {
      const differing = registrationDifferences(existing, normalized.value);
      entries.push(differing.length === 0 ? { platform_secret_id: id, action: "unchanged" } : { platform_secret_id: id, action: "conflict", fields: differing });
    }
  }
  return { schema: "platform-seed-plan/v1", environment, entries, counts: countsOf(entries) };
}

export interface SeedApplyResult {
  schema: "platform-seed-result/v1";
  environment: PlatformEnvironment;
  created: string[];
  unchanged: string[];
  /** En eksisterende oppføring med ANNEN metadata: ALDRI overskrevet (eieren bruker `updateMetadata`); feltnavn, ingen verdier. */
  conflicts: Array<{ platform_secret_id: string; fields: string[] }>;
  /** Avvist av registeret (validering/vault-referanse i bruk): kode, ingen verdier. */
  rejected: Array<{ platform_secret_id: string; code: string }>;
}

/** Idempotent: eksisterende like oppføringer røres ikke (ingen ny versjon/revisjon); konflikter overskrives aldri. Hver registrering er sin egen transaksjon; en gjentatt kjøring fullfører resten. */
export async function applyPlatformSeed(registry: Pick<PlatformSecretRegistry, "register">, environment: PlatformEnvironment, actor: PlatformActorInput): Promise<SeedApplyResult> {
  const result: SeedApplyResult = { schema: "platform-seed-result/v1", environment, created: [], unchanged: [], conflicts: [], rejected: [] };
  for (const reg of platformSeedRegistrations(environment)) {
    const id = String(reg["platform_secret_id"]);
    try {
      const r = await registry.register(reg, actor);
      (r.created ? result.created : result.unchanged).push(id);
    } catch (err) {
      if (err instanceof PlatformRegistryError && err.code === "registration_conflict") result.conflicts.push({ platform_secret_id: id, fields: err.fields ?? [] });
      else if (err instanceof PlatformRegistryError && (err.code === "vault_ref_in_use" || err.code === "validation_failed" || err.code === "entry_retired")) result.rejected.push({ platform_secret_id: id, code: err.code });
      else throw err;
    }
  }
  return result;
}

/**
 * EIERENS sjekkliste for verdiflyttingen (BLOCKED_EXTERNAL: kun eieren kan opprette konto/prosjekt/identitet og flytte ekte verdier). Samme trinn står i docs/runbooks/WPMC5A_PLATFORM_SECRETS.md (en test
 * låser at hvert trinn-id og hver tittel finnes der). Ingenting her utføres av koden.
 */
export interface OwnerChecklistStep {
  id: string;
  title: string;
  detail: string;
}

export const PLATFORM_SEED_OWNER_CHECKLIST: readonly OwnerChecklistStep[] = [
  { id: "S1", title: "Opprett et SEPARAT Infisical-prosjekt for plattformen", detail: "Ikke tenant-prosjektet. Miljøer med slug dev, staging og prod (slug = plattformmiljøets navn); recovery er et fjerde miljø som INFISICAL_PLATFORM_ENV også tillater, og opprettes bare hvis du registrerer recovery-oppføringer. Ett prosjekt per miljøgrense hvis du vil ha fysisk skille (HF3 §6.1)." },
  { id: "S2", title: "Opprett mappene registeret refererer til", detail: "/dns, /cloud, /deploy og /db i hvert miljø (en mappe må finnes før noe kan skrives dit)." },
  { id: "S3", title: "Opprett en NY maskinidentitet (universal auth) for plattformen", detail: "Egen identitet, ikke tenant-leserens. Minste rettighet: bare describeSecret (metadata) frem til MC9 kobler verdilesing (resolve); readValue gis først da, begrenset til miljø og sti. Ingen tilgang til tenant-prosjektet. Sett IP-begrensning hvis mulig (plan-krav for betingelser er ikke verifisert)." },
  { id: "S4", title: "Legg plattformens nøkler kun i host-miljøet til migrate", detail: "INFISICAL_PLATFORM_URL, _CLIENT_ID, _CLIENT_SECRET, _PROJECT_ID, _ENV, JARVIS_PLATFORM_DB_USER, JARVIS_PLATFORM_DB_PASSWORD (minst 24 tegn, unikt) og JARVIS_PLATFORM_VAULT=on. ALDRI i api- eller worker-miljøet." },
  { id: "S5", title: "Kjør migrate og kontroller rollen og hvelvet", detail: "ops/nas/platform-secrets.sh status og verify-vault. Begge må være grønne før noe flyttes." },
  { id: "S6", title: "Kjør seed (tørrkjøring først)", detail: "ops/nas/platform-secrets.sh seed --environment prod, deretter --confirm <miljø>. Oppføringene starter som not_migrated; ingenting rører en verdi." },
  { id: "S7", title: "Flytt verdiene i platform-vault: roter, ikke kopier", detail: "For hver oppføring med lagring platform_vault: opprett en NY verdi hos leverandøren, legg den på oppgitt sti og nøkkel i Infisical, og kjør mark-migrated <id>. Kommandoen verifiserer at verdien finnes (metadata) og setter rotasjonsgrunnlaget." },
  { id: "S8", title: "Bekreft rot-hemmelighetene som blir i host-miljøet", detail: "For hver oppføring med lagring host_env eller offline_escrow: bekreft at verdien er rotert eller nyopprettet og lagret på planlagt sted, og kjør mark-migrated <id> --owner-confirmed. special-oppføringer roteres bare etter testet prosedyre." },
  { id: "S9", title: "Fjern den gamle kopien først når MC9 er gjort", detail: "Infra-verktøyene leser fortsatt den gamle miljøvariabelen i api (se tabellen over isolasjonsgjeld). Fjern den fra .env og service-env når verktøyene er flyttet til Platform Plane, og kjør confirm-legacy-removed <id>." },
  { id: "S10", title: "Sett opp rotasjonsrutinen", detail: "Kjør stale ukentlig og lever rapporten til EV-17 når koblingen finnes (DEFERRED). Inntil da: les rapporten selv og kjør mark-rotated <id> etter hver rotasjon." }
];
