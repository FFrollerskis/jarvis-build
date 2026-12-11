import {
  ResolutionScopeSchema, VAULT_ENVIRONMENTS, buildVaultLocator, isVaultEnvironment, parseVaultLocator, resolutionScopeKey, vaultLocatorPath,
  type ResolutionScope, type VaultEnvironment, type VaultLocatorParts
} from "@jarvis/contracts";
import type { IdentityAcquireResult, IdentityDenial, IdentityGrant, MachineIdentityProvider, OrgVaultReader, VaultReadFailure, VaultReadResult } from "@jarvis/core";
import { ControlTargetHttpError, isObj, jsonRequest, normalizeBaseUrl, numOrNull } from "./control-target-http.ts";
import { UnsafeVendorUrlError } from "./url-safety.ts";

/**
 * WP-MC5b (K1, K4, K5; HF3 §5.1/§6.1, D-MC-04/09/32): TENANT-sidens leverandørgrense mot Infisical (selvhostet hvelv, D-35): `InfisicalOrgVaultReader` (leser ÉN verdi for en lokator `orgs/<tenant>/<miljø>/<navn>` med en scope-bundet grant) og
 * `InfisicalMachineIdentityProvider` (kortlevd universal-auth-innlogging PER SCOPE). SEPARAT fra `InfisicalSecretProvider` (gateway.ts, uendret: ÉN identitet, ÉTT miljø, ingen sti) og fra plattform-leseren (MC5a, `INFISICAL_PLATFORM_*`).
 *
 * D-64 (CORE_DEPENDENCY_DECISION_REQUIRED=false): Infisical er valgt (D-35); registeret, policyen, scope-modellen og revisjonen er Jarvis-eide (`@jarvis/core/vault-v2`), og kjernen kjenner kun portene `OrgVaultReader`/`MachineIdentityProvider`.
 *
 * SIKKERHET: verdien og tokenet finnes KUN i minnet (token i ES-#private felt, aldri serialisert) og forlater aldri denne filen utenom `found` (verdien) og selve innloggingen. Hver feil er en av en LUKKET liste faste koder - aldri leverandørens tekst, en URL eller en verdi.
 * MILJØ- OG SCOPE-BINDING (forsvar i dybden, K4): leseren er bundet til ÉTT miljø og avviser en lokator for et annet miljø, en ugyldig lokator og en grant for et annet scope enn lokatoren FØR noe nettverkskall (ikke engang et token brukes). Et svar for et annet miljø/prosjekt/en
 * annen mappe enn forespurt avvises (`invalid_response`). Ingen redirects, kroppen er begrenset (1 MB), GET gjentas begrenset på 429/5xx, klartekst-http kun til loopback/enkelt-ords docker-navn.
 *
 * ENDEPUNKTER - verifiseringsstatus (ærlighet, samme standard som MC5a): kun innloggingen (`POST /api/v1/auth/universal-auth/login`, `clientId` + `clientSecret` -> `accessToken`, `expiresIn`) er bekreftet i et SØKESAMMENDRAG av offisiell dokumentasjon (2026-12-10; infisical.com er
 * ikke nåbar fra byggemaskinen). Lesingen bruker `/api/v3/secrets/raw/{navn}` (deprecated i dokumentasjonen, men endepunktet repoet allerede bruker); `secretPath`, `expandSecretReferences=false` og skjult-plassholderen er `unverified` (kun fake-server). Provisjonering (prosjekt, miljø, mappe,
 * identitet, rolle, medlemskap) og rotasjonsutførelse er DEFERRED (BLOCKED_EXTERNAL): se `INFISICAL_ORG_VAULT_CAPABILITIES` og docs/runbooks/WPMC5B_VAULT_V2.md.
 */
const SERVICE = "infisical-org";
const HIDDEN_PLACEHOLDER = "<hidden-by-infisical>";
const MAX_VALUE_CHARS = 65_536;
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{10,4096}$/;
const PROJECT_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CLIENT_ID_SHAPE = /^[^\s\u0000-\u001f\u007f]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CLIENT_SECRET_SHAPE = /^[^\s\u0000-\u001f\u007f]{1,512}$/;
/** Et tokens levetid: aldri lenger enn dette uansett hva leverandøren lover (kort levetid, HF3 §5.1), og fornyes i god tid (60 s margin). Ukjent levetid = 10 minutter. */
export const ORG_IDENTITY_MAX_TOKEN_MS = 15 * 60_000;
const DEFAULT_TOKEN_MS = 10 * 60_000;
const TOKEN_MARGIN_MS = 60_000;

/** Klartekst-http KUN til loopback og enkelt-ords docker-navn (`http://infisical:8080`); alt annet krever https (klienthemmeligheten og verdiene går ellers i klartekst over et nett). */
function transportAllowed(baseUrl: string): boolean {
  if (baseUrl.startsWith("https://")) return true;
  const host = baseUrl.replace(/^http:\/\//, "").replace(/:\d{1,5}$/, "");
  return /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(host) || /^[A-Za-z][A-Za-z0-9-]*$/.test(host);
}

export type InfisicalOrgCapabilityStatus = "IMPLEMENTED" | "PARTIAL" | "DEFERRED";
export interface InfisicalOrgCapability {
  readonly capability: string;
  readonly status: InfisicalOrgCapabilityStatus;
  readonly risk: "A" | "B" | "C" | "D" | "-";
  readonly verification: "VERIFIED_OFFICIAL_SEARCH_SNIPPET" | "unverified" | "n/a";
  readonly note: string;
}

/** D-41-matrise (regel 11) for tenant-siden: bygget, delvis bygget eller eksplisitt DEFERRED med begrunnelse - aldri stille utelatt. `risk` = risikoklassen (A-D styrer HVORDAN, aldri OM eieren har kapabiliteten). Runbook-tabellen og denne er like (test). */
export const INFISICAL_ORG_VAULT_CAPABILITIES: readonly InfisicalOrgCapability[] = [
  { capability: "Innlogging pr identitet (universal auth, POST /api/v1/auth/universal-auth/login)", status: "IMPLEMENTED", risk: "-", verification: "VERIFIED_OFFICIAL_SEARCH_SNIPPET", note: "clientId + clientSecret -> accessToken, expiresIn (sekunder); ett token pr scope-nøkkel, kort levetid, single-flight, aldri delt mellom scope, kun i minnet; kroppsformat (JSON vs skjema) og standard-TTL er ikke bekreftet" },
  { capability: "Lese verdi (GET /api/v3/secrets/raw/{navn} med secretPath)", status: "IMPLEMENTED", risk: "D", verification: "unverified", note: "v3 raw er deprecated i dokumentasjonen (v4 finnes, parametrene ikke bekreftet); secretPath, expandSecretReferences=false og skjult-plassholderen er ikke bekreftet mot en ekte instans; miljø/scope avvises før nettverk" },
  { capability: "Skrive/slette verdi", status: "DEFERRED", risk: "-", verification: "n/a", note: "verdiflytting og -rotasjon er eierens handling (BLOCKED_EXTERNAL); ingen kode i denne pakken skriver eller sletter en hemmelighetsverdi" },
  { capability: "Tilgangsstyring pr sti/miljø (project roles med describeSecret/readValue og betingelser på environment/secretPath)", status: "DEFERRED", risk: "-", verification: "VERIFIED_OFFICIAL_SEARCH_SNIPPET", note: "dokumentert mulig (sammendrag); eieren setter det opp i Infisical (BLOCKED_EXTERNAL); koden håndhever miljø/tenant/scope uavhengig av det" },
  { capability: "Rotasjon (Secret Rotation V2)", status: "DEFERRED", risk: "-", verification: "unverified", note: "rotasjonstypene dekker ikke vilkårlige tenant-nøkler og on-demand-endepunktet er ikke bekreftet; `rotation_required` + runbook-steg i stedet (registeret er rotasjonsmotoren, ingen ekstern rotator)" },
  { capability: "Provisjonering (prosjekter, miljøer, mapper, maskinidentiteter, roller, medlemskap)", status: "DEFERRED", risk: "-", verification: "unverified", note: "BLOCKED_EXTERNAL: prosjekt- og miljøoppretting er kun delvis bekreftet i sammendrag; mapper og identitetsmedlemskap er ikke bekreftet; en provisjonerings-identitet er bevisst ikke gitt til api/worker" }
];

// ------------------------------------------------------------------------------------------------------------------------------------------------ feilklassifisering

function classify(err: unknown): VaultReadFailure {
  if (err instanceof ControlTargetHttpError) {
    if (err.message === "response_too_large" || err.message.startsWith(`${SERVICE}_invalid_response:`)) return "invalid_response";
    if (err.httpStatus === 401) return "auth_failed";
    if (err.httpStatus === 403) return "forbidden";
    return "http_error";
  }
  if (err instanceof UnsafeVendorUrlError) return "http_error";
  if (err instanceof TypeError) return "unreachable";
  const name = typeof err === "object" && err !== null && "name" in err ? (err as { name?: unknown }).name : null;
  if (name === "TimeoutError" || name === "AbortError") return "unreachable";
  return "http_error";
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ leser

export interface InfisicalOrgVaultConfig {
  readonly baseUrl: string;
  readonly projectId: string;
  /** Det ENE miljøet instansen er bundet til (prosessens validerte miljø; også Infisical-miljøets slug). */
  readonly environment: VaultEnvironment;
}

export type InfisicalOrgVaultConfigResult = { ok: true; config: InfisicalOrgVaultConfig } | { ok: false; problems: string[] };

/** Konfig fra miljøet: samme URL og prosjekt som tenant-hvelvet (`INFISICAL_URL`, `INFISICAL_PROJECT_ID`), men miljøet er et EKSPLISITT, validert argument (aldri en stille `dev`). Kun faste koder i feil. */
export function infisicalOrgVaultConfigFromEnv(env: Readonly<Record<string, string | undefined>>, environment: VaultEnvironment): InfisicalOrgVaultConfigResult {
  const problems: string[] = [];
  const read = (name: string): string => (env[name] ?? "").trim();
  let baseUrl = "";
  const url = read("INFISICAL_URL");
  if (url === "") problems.push("INFISICAL_URL:missing");
  else {
    try {
      baseUrl = normalizeBaseUrl(url, SERVICE);
      if (!transportAllowed(baseUrl)) problems.push("INFISICAL_URL:insecure_http");
    } catch {
      problems.push("INFISICAL_URL:invalid");
    }
  }
  const projectId = read("INFISICAL_PROJECT_ID");
  if (projectId === "") problems.push("INFISICAL_PROJECT_ID:missing");
  else if (!PROJECT_ID_SHAPE.test(projectId)) problems.push("INFISICAL_PROJECT_ID:invalid");
  if (!isVaultEnvironment(environment)) problems.push("environment:invalid");
  return problems.length > 0 ? { ok: false, problems } : { ok: true, config: { baseUrl, projectId, environment } };
}

export interface InfisicalOrgVaultOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export class InfisicalOrgVaultReader implements OrgVaultReader {
  readonly environment: VaultEnvironment;
  private readonly baseUrl: string;
  private readonly projectId: string;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;
  private readonly now: () => number;

  constructor(config: InfisicalOrgVaultConfig, options: InfisicalOrgVaultOptions = {}) {
    let baseUrl = "";
    try {
      baseUrl = normalizeBaseUrl(config?.baseUrl, SERVICE);
    } catch {
      throw new Error("infisical_org_vault_config_invalid");
    }
    if (!transportAllowed(baseUrl) || typeof config.projectId !== "string" || !PROJECT_ID_SHAPE.test(config.projectId) || !(VAULT_ENVIRONMENTS as readonly string[]).includes(config.environment)) throw new Error("infisical_org_vault_config_invalid");
    this.baseUrl = baseUrl;
    this.projectId = config.projectId;
    this.environment = config.environment;
    this.sleep = options.sleep;
    this.now = options.now ?? Date.now;
  }

  toJSON(): { name: string; environment: VaultEnvironment } {
    return { name: "infisical-org-vault", environment: this.environment };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `InfisicalOrgVaultReader<${this.environment}>`;
  }

  /** `null` = lokatoren og grantet er gyldige for dette miljøet og scopet; ellers feilkoden. Skjer FØR noe nettverkskall (og før tokenet leses). */
  private reject(locator: VaultLocatorParts, grant: IdentityGrant): VaultReadFailure | null {
    if (!isObj(locator) || typeof locator.tenant_id !== "string" || typeof locator.environment !== "string" || typeof locator.name !== "string") return "invalid_locator";
    // Lokatoren bygges og valideres KUN via kontraktens ene bygger/validator (aldri en egen strengbygging her).
    let parts: VaultLocatorParts;
    try {
      const parsed = parseVaultLocator(buildVaultLocator(locator));
      if (!parsed.ok) return "invalid_locator";
      parts = parsed.parts;
    } catch {
      return "invalid_locator";
    }
    if (parts.environment !== this.environment) return "environment_mismatch";
    if (grant === null || typeof grant !== "object" || typeof grant.token !== "function" || !isObj(grant.scope as unknown)) return "scope_mismatch";
    if (grant.scope.tenant_id !== parts.tenant_id || grant.scope.environment !== parts.environment || grant.scope_key !== resolutionScopeKey(grant.scope)) return "scope_mismatch";
    if (!(grant.expires_at_ms > this.now())) return "auth_failed";
    return null;
  }

  /** Svarets omfang: finnes feltene `environment`/`workspace`/`workspaceId`/`projectId`/`secretPath` i svaret, MÅ de være lik det som ble forespurt (parameternavnene er `unverified`, og svaret er den eneste sperren mot at leverandøren velger et annet omfang). */
  private inScope(secret: Record<string, unknown>, secretPath: string): boolean {
    const same = (value: unknown, expected: string): boolean => value === undefined || value === null || value === expected;
    return same(secret["environment"], this.environment) && same(secret["workspace"], this.projectId) && same(secret["workspaceId"], this.projectId) && same(secret["projectId"], this.projectId) && same(secret["secretPath"], secretPath);
  }

  async read(locator: VaultLocatorParts, grant: IdentityGrant): Promise<VaultReadResult> {
    const rejected = this.reject(locator, grant);
    if (rejected !== null) return { status: "unavailable", reason: rejected };
    const { secretPath, key } = vaultLocatorPath(locator);
    const token = grant.token();
    if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) return { status: "unavailable", reason: "auth_failed" };
    const qs = new URLSearchParams({ workspaceId: this.projectId, environment: this.environment, secretPath, expandSecretReferences: "false" }).toString();
    let res;
    try {
      res = await jsonRequest({
        service: SERVICE, method: "GET", url: `${this.baseUrl}/api/v3/secrets/raw/${encodeURIComponent(key)}?${qs}`, headers: { authorization: `Bearer ${token}` }, secrets: [token], acceptStatus: [401, 403, 404],
        ...(this.sleep ? { sleep: this.sleep } : {})
      });
    } catch (err) {
      return { status: "unavailable", reason: classify(err) };
    }
    if (res.status === 401) return { status: "unavailable", reason: "auth_failed" };
    if (res.status === 403) return { status: "unavailable", reason: "forbidden" };
    if (res.status === 404) return { status: "absent" };
    const secret = isObj(res.json) && isObj(res.json["secret"]) ? res.json["secret"] : null;
    if (secret === null || secret["secretKey"] !== key || !this.inScope(secret, secretPath)) return { status: "unavailable", reason: "invalid_response" };
    // Identiteten kan se at hemmeligheten finnes men ikke lese VERDIEN: plassholderen er ALDRI en verdi.
    if (secret["secretValueHidden"] === true || secret["secretValue"] === HIDDEN_PLACEHOLDER) return { status: "unavailable", reason: "forbidden" };
    const value = secret["secretValue"];
    if (typeof value !== "string") return { status: "unavailable", reason: "invalid_response" };
    if (value.length > MAX_VALUE_CHARS) return { status: "unavailable", reason: "invalid_value" };
    // En tom streng er aldri en gyldig credential (D-236): behandles som ikke satt.
    return value === "" ? { status: "absent" } : { status: "found", value };
  }
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ maskinidentitet (K5)

export interface IdentityCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

/**
 * Porten som sier HVILKEN Infisical-identitet som gjelder for et scope (`null` = ingen identitet konfigurert: avslag, aldri en bredere). Levering av identitetene i drift er BLOCKED_EXTERNAL/MC9 (eieren oppretter en maskinidentitet per organisasjon og miljø; en megler på Platform Plane
 * leverer dem kortlevd): uten en kilde nekter `enforce` styrte refs (`scope_unavailable`), og `observe` virker fullt ut.
 */
export interface IdentityCredentialSource {
  credentialsFor(scope: ResolutionScope): IdentityCredentials | null;
}

/**
 * Fast kart (tester og en senere megler): `tenant_id/miljø` -> identitet. Aldri en felles standardidentitet. Kartet (med klienthemmelighetene) ligger i et ES-`#private` felt (B-L2): `util.inspect` (også med `customInspect: false`/`showHidden`), `JSON.stringify`, `String()` og malstrenger
 * viser aldri en klienthemmelighet.
 */
export class StaticIdentityCredentialSource implements IdentityCredentialSource {
  readonly #map: ReadonlyMap<string, IdentityCredentials>;
  constructor(map: ReadonlyMap<string, IdentityCredentials>) {
    this.#map = map;
  }
  credentialsFor(scope: ResolutionScope): IdentityCredentials | null {
    return this.#map.get(`${scope.tenant_id}/${scope.environment}`) ?? null;
  }
  toJSON(): { name: string; identities: number } {
    return { name: "static-identity-source", identities: this.#map.size };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `StaticIdentityCredentialSource<${this.#map.size}>`;
  }
}

class Grant implements IdentityGrant {
  readonly #token: string;
  constructor(readonly scope: ResolutionScope, readonly scope_key: string, readonly expires_at_ms: number, token: string) {
    this.#token = token;
  }
  token(): string {
    return this.#token;
  }
  toJSON(): { scope_key: string; expires_at_ms: number } {
    return { scope_key: this.scope_key, expires_at_ms: this.expires_at_ms };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `IdentityGrant<${this.scope.tenant_id}/${this.scope.environment}/${this.scope.job_class}>`;
  }
}

export interface InfisicalIdentityOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Tak på antall bufrede oppføringer (tokens og negative avslag hver for seg): en jobb-id pr kall (`job_id` er del av scope-nøkkelen) ville ellers latt bufferet vokse uten grense (B-L1). Eldste oppføring fjernes først. */
export const ORG_IDENTITY_CACHE_MAX_ENTRIES = 512;
/** Negativ cache (B-L3): et avslått innloggingsforsøk huskes pr scope-nøkkel i et vindu, så 25 kall mot en tilbakekalt/utilgjengelig identitet gir høyst ÉTT forsøk pr vindu. Tilbakekalt (400/401/403) 30 s; forbigående feil (nettverk, 5xx, ugyldig svar) 5 s. */
export const ORG_IDENTITY_REVOKED_BACKOFF_MS = 30_000;
export const ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS = 5_000;
/** Hvor mange tenantinvalideringer som huskes (WP-MC6a): et pågående innloggingsforsøk varer høyst sekunder, så en kort hale holder. */
export const ORG_IDENTITY_INVALIDATION_MEMORY = 256;

interface NegativeEntry {
  readonly code: IdentityDenial;
  readonly until_ms: number;
}

/**
 * Universal-auth-innlogging PER SCOPE (verifisert endepunkt, sammendragsnivå): ett token per scope-nøkkel (tenant, miljø, jobbklasse, jobb-id), bufret til utløp (maks 15 minutter, fornyes 60 s før), single-flight per nøkkel, aldri delt mellom scope, kun i minnet. En 401/403/400 fra innloggingen
 * (ugyldig/tilbakekalt identitet) er `identity_revoked`; en nettverks-/5xx-feil `identity_unavailable`; ingen identitet for scopet `identity_unavailable`; et ugyldig scope `scope_invalid`. ALDRI en fallback til en annen identitet.
 * Fiks-runde 1: bufferet ryddes (utløpt oppføring slettes ved oppslag; utløpte fjernes og antallet kappes ved innsetting, B-L1), et avslått forsøk huskes i et kort vindu (negativ cache, B-L3), og klienthemmeligheten ligger i et `#private` felt (B-L2).
 */
export class InfisicalMachineIdentityProvider implements MachineIdentityProvider {
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;
  /** ES-`#private` (B-L2): kilden bærer klienthemmelighetene; ingenting skal kunne leses ut av leverandøren via `util.inspect`/`JSON.stringify`. */
  readonly #source: IdentityCredentialSource;
  private readonly cache = new Map<string, Grant>();
  private readonly negative = new Map<string, NegativeEntry>();
  private readonly inflight = new Map<string, Promise<IdentityAcquireResult>>();
  /**
   * De siste tenantinvalideringene (WP-MC6a): et innloggingsforsøk som startet før en dekkende invalidering bufres ikke. Rekkefølgen er et TELLERNUMMER (ikke klokken: to hendelser i samme millisekund ville ellers være uavgjort). Begrenset i antall; `invalidationFloor` er
   * det høyeste nummeret som er glemt, og et forsøk som startet før det behandles som invalidert (konservativt).
   */
  private readonly invalidations: Array<{ readonly tenant_id: string; readonly environment: string | null; readonly seq: number }> = [];
  private invalidationSeq = 0;
  private invalidationFloor = 0;

  constructor(config: { readonly baseUrl: string }, source: IdentityCredentialSource, options: InfisicalIdentityOptions = {}) {
    let baseUrl = "";
    try {
      baseUrl = normalizeBaseUrl(config?.baseUrl, SERVICE);
    } catch {
      throw new Error("infisical_org_identity_config_invalid");
    }
    if (!transportAllowed(baseUrl)) throw new Error("infisical_org_identity_config_invalid");
    this.#source = source;
    this.baseUrl = baseUrl;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep;
  }

  toJSON(): { name: string } {
    return { name: "infisical-org-identity" };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "InfisicalMachineIdentityProvider";
  }

  /** Antall oppføringer akkurat nå (tokens, negative avslag) - for tester av ryddingen; aldri innholdet. */
  cacheSizes(): { readonly tokens: number; readonly negative: number } {
    return { tokens: this.cache.size, negative: this.negative.size };
  }

  acquire(scope: ResolutionScope): Promise<IdentityAcquireResult> {
    const parsed = ResolutionScopeSchema.safeParse(scope);
    if (!parsed.success) return Promise.resolve({ status: "denied", code: "scope_invalid" });
    const key = resolutionScopeKey(parsed.data);
    const now = this.now();
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      if (cached.expires_at_ms - TOKEN_MARGIN_MS > now) return Promise.resolve({ status: "granted", grant: cached });
      this.cache.delete(key); // utløpt (eller innenfor fornyelsesmarginen): fjernes ved oppslag, aldri liggende til evig tid (B-L1)
    }
    const refused = this.negative.get(key);
    if (refused !== undefined) {
      if (refused.until_ms > now) return Promise.resolve({ status: "denied", code: refused.code });
      this.negative.delete(key);
    }
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    const attempt = this.login(parsed.data, key);
    this.inflight.set(key, attempt);
    const clear = (): void => {
      if (this.inflight.get(key) === attempt) this.inflight.delete(key);
    };
    void attempt.then(clear, clear);
    return attempt;
  }

  invalidate(scope: ResolutionScope): void {
    const parsed = ResolutionScopeSchema.safeParse(scope);
    if (parsed.success) this.cache.delete(resolutionScopeKey(parsed.data));
  }

  /**
   * WP-MC6a (K5): fjerner ALLE bufrede identitetstokens for en tenant (og valgfritt kun ett miljø). Kalles når en tilkobling stoppes (`suspended`/`revoked`/`retired`), så et token som allerede er hentet ikke blir liggende i minnet etter at tilkoblingen er stoppet. Et
   * innloggingsforsøk som er i gang og ble STARTET før dette kallet bufres ikke når det ferdigstilles (kallet som ventet på det får fortsatt sitt svar: det startet før stoppen). Negative avslag røres ikke (de nekter allerede). Returnerer antall fjernede tokens, aldri innholdet.
   */
  invalidateTenant(tenantId: string, environment?: string): number {
    if (typeof tenantId !== "string" || tenantId === "") return 0;
    if (environment !== undefined && !isVaultEnvironment(environment)) return 0;
    this.invalidationSeq += 1;
    this.invalidations.push({ tenant_id: tenantId, environment: environment ?? null, seq: this.invalidationSeq });
    if (this.invalidations.length > ORG_IDENTITY_INVALIDATION_MEMORY) {
      const dropped = this.invalidations.splice(0, this.invalidations.length - ORG_IDENTITY_INVALIDATION_MEMORY);
      this.invalidationFloor = Math.max(this.invalidationFloor, ...dropped.map((entry) => entry.seq));
    }
    let removed = 0;
    for (const [key, grant] of [...this.cache]) {
      if (grant.scope.tenant_id === tenantId && (environment === undefined || grant.scope.environment === environment)) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Er det gjort en tenantinvalidering som dekker dette scopet etter at innloggingen startet (tellernummeret `startSeq` ble lest ved start)? En glemt invalidering etter start regnes som en treff (konservativt). */
  private invalidatedSince(scope: ResolutionScope, startSeq: number): boolean {
    if (startSeq < this.invalidationFloor) return true;
    return this.invalidations.some((entry) => entry.seq > startSeq && entry.tenant_id === scope.tenant_id && (entry.environment === null || entry.environment === scope.environment));
  }

  /** Fjerner utløpte oppføringer og kapper antallet FØR en ny settes inn (eldste først; `Map` bevarer innsettingsrekkefølgen). */
  private prune<T>(map: Map<string, T>, expired: (entry: T) => boolean): void {
    for (const [key, entry] of map) if (expired(entry)) map.delete(key);
    while (map.size >= ORG_IDENTITY_CACHE_MAX_ENTRIES) {
      const oldest = map.keys().next();
      if (oldest.done === true) break;
      map.delete(oldest.value);
    }
  }

  private remember(key: string, code: IdentityDenial, windowMs: number): IdentityAcquireResult {
    const now = this.now();
    this.prune(this.negative, (entry) => entry.until_ms <= now);
    this.negative.delete(key);
    this.negative.set(key, { code, until_ms: now + windowMs });
    return { status: "denied", code };
  }

  private async login(scope: ResolutionScope, key: string): Promise<IdentityAcquireResult> {
    const startSeq = this.invalidationSeq;
    const denied = (code: IdentityDenial): IdentityAcquireResult => ({ status: "denied", code });
    let creds: IdentityCredentials | null;
    try {
      creds = this.#source.credentialsFor(scope);
    } catch {
      return denied("identity_unavailable");
    }
    if (creds === null || typeof creds.clientId !== "string" || !CLIENT_ID_SHAPE.test(creds.clientId) || typeof creds.clientSecret !== "string" || !CLIENT_SECRET_SHAPE.test(creds.clientSecret)) return denied("identity_unavailable");
    let res;
    try {
      res = await jsonRequest({
        service: SERVICE, method: "POST", url: `${this.baseUrl}/api/v1/auth/universal-auth/login`, body: { clientId: creds.clientId, clientSecret: creds.clientSecret },
        secrets: [creds.clientSecret, creds.clientId], acceptStatus: [400, 401, 403], ...(this.sleep ? { sleep: this.sleep } : {})
      });
    } catch {
      return this.remember(key, "identity_unavailable", ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS);
    }
    if (!res.ok) return this.remember(key, "identity_revoked", ORG_IDENTITY_REVOKED_BACKOFF_MS);
    const body = isObj(res.json) ? res.json : {};
    const accessToken = body["accessToken"];
    if (typeof accessToken !== "string" || !TOKEN_SHAPE.test(accessToken)) return this.remember(key, "identity_unavailable", ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS);
    const expiresIn = numOrNull(body["expiresIn"]);
    const lifetimeMs = Math.min(expiresIn !== null && expiresIn > 0 ? expiresIn * 1000 : DEFAULT_TOKEN_MS, ORG_IDENTITY_MAX_TOKEN_MS);
    const now = this.now();
    const grant = new Grant(scope, key, now + lifetimeMs, accessToken);
    // WP-MC6a: en tenantinvalidering etter at innloggingen startet (en tilkobling ble stoppet mens den pågikk): kallet får sitt token, men det bufres ikke.
    if (this.invalidatedSince(scope, startSeq)) return { status: "granted", grant };
    this.prune(this.cache, (entry) => entry.expires_at_ms <= now);
    this.negative.delete(key);
    this.cache.delete(key);
    this.cache.set(key, grant);
    return { status: "granted", grant };
  }
}
