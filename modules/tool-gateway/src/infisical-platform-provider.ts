import {
  PLATFORM_ENVIRONMENTS, VAULT_KEY_RE, VAULT_PATH_RE,
  type PlatformEnvironment, type PlatformSecretInspectResult, type PlatformSecretListResult, type PlatformSecretLocator, type PlatformSecretMetadata, type PlatformSecretReadResult,
  type PlatformSecretWriteResult, type PlatformVaultFailure, type PlatformVaultHealth, type WritablePlatformSecretProvider
} from "@jarvis/core";
import { ControlTargetHttpError, isObj, jsonRequest, normalizeBaseUrl, numOrNull, type JsonResponse } from "./control-target-http.ts";
import { UnsafeVendorUrlError } from "./url-safety.ts";
import { vendorTimestamp } from "./vendor-text.ts";

/**
 * WP-MC5a (K4, D-MC-33, HF3 §6.1): `PlatformSecretProvider` mot Infisical (selvhostet hvelv, D-35) - plattformens EGET hvelv, SEPARAT fra tenant-leseren (`InfisicalSecretProvider` i gateway.ts, som IKKE endres og
 * IKKE importeres her): egen konfigurasjon (`INFISICAL_PLATFORM_*`), eget Infisical-PROSJEKT, egen maskinidentitet, ett MILJØ per instans. Avvises i konfigurasjonen hvis prosjekt, klient-id eller klienthemmelighet er
 * den samme som tenant-hvelvets (en tenant-leser kan aldri bli en plattform-leser og omvendt). Sammenligningen skjer mot det miljøet prosessen FAKTISK har: plattform-CLI-en kjører i `migrate`, som (fiks-runde 1, B-M1)
 * får tenant-hvelvets prosjekt- og klient-ID (identifikatorer, ikke hemmeligheter) men aldri klienthemmeligheten; samme klient-id er samme identitet, så hemmelighets-sammenligningen er kun et ekstra nett der begge står i samme miljø.
 *
 * D-64 Core-vs-Adapter (CORE_DEPENDENCY_DECISION_REQUIRED=false): Infisical er valgt (D-35) og ligger bak porten `PlatformSecretProvider` i kjernen (regel 3). Jarvis eier registeret (hva som finnes, hvem som har lov,
 * rotasjon, revisjon); leverandøren eier kun lagringen av VERDIEN. Ingen domenemodell avhenger av Infisicals API-form.
 *
 * SIKKERHET: verdier, tokens og klienthemmeligheten finnes KUN i minnet (klienthemmelighet og token er ES-#private, ikke serialiserbare, B-L10) og forlater aldri denne klassen utenom `read` -> `found` (verdien) og selve innloggingen. Hver feil er en av en lukket liste faste koder
 * (`PlatformVaultFailure`) - ALDRI leverandørens tekst, en URL eller en verdi (leverandørens feilmelding kan sitere både klienthemmeligheten og tokenet; den kastes). Ingenting logges. Alle kall går via
 * `jsonRequest`/`guardedFetch` (ren http(s)-URL, ingen redirects følges, kroppen er begrenset til 1 MB, GET gjentas begrenset på 429/5xx, en MUTASJON gjentas aldri på 5xx - JARVIS-018). Miljø-bindingen
 * (en lokator for et annet miljø enn instansens avvises FØR noe nettverkskall, ikke engang innlogging) og lokatorens form (samme mønstre som registerets CHECK) er håndhevet i kode.
 *
 * Et SVAR for et annet miljø/prosjekt/en annen mappe enn forespurt avvises (B-L8: `invalid_response`; i lister telles raden som skipped), `read` ber leverandøren ikke utvide hemmelighetsreferanser
 * (`expandSecretReferences=false`), og klartekst-http godtas kun til loopback og enkelt-ords docker-navn (B-L9: ellers https; kontrollen ligger her, ikke i den delte `normalizeBaseUrl`).
 *
 * ENDEPUNKTER - verifiseringsstatus (ærlighet): kun innloggingen er bekreftet i et søkesammendrag av offisiell dokumentasjon (`VERIFIED_OFFICIAL_SEARCH_SNIPPET`, jf. D-297/D-337). `/api/v3/secrets/raw*` er
 * markert deprecated i dokumentasjonen men er det repoet allerede bruker (WP-E1); `secretPath`, `viewSecretValue`, `recursive`, `include_imports`, skjult-plassholder og PATCH-then-POST-upsert er `unverified`
 * mot en ekte instans (kun fake-server). Se `INFISICAL_PLATFORM_CAPABILITIES` og docs/runbooks/WPMC5A_PLATFORM_SECRETS.md.
 */
const SERVICE = "infisical-platform";
const MAX_LISTED = 500;
const MAX_VALUE_CHARS = 65_536;
const HIDDEN_PLACEHOLDER = "<hidden-by-infisical>";
/** Et token havner i en Authorization-header: lukket tegnsett (aldri CR/LF/mellomrom). Infisicals tokens er JWT-er (base64url + punktum). */
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{10,4096}$/;
const PROJECT_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
// Ingen blanke og ingen kontrolltegn i en identitet/hemmelighet fra miljøet (innlimt fra en terminal/.env): kontrolltegnene er selve poenget med mønsteret.
// eslint-disable-next-line no-control-regex
const CLIENT_ID_SHAPE = /^[^\s\u0000-\u001f\u007f]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CLIENT_SECRET_SHAPE = /^[^\s\u0000-\u001f\u007f]{1,512}$/;
/**
 * Klartekst-http KUN til loopback og enkelt-ords docker-navn (repoets mønster `http://infisical:8080`); alt annet krever https (fiks-runde 1, B-L9): klienthemmeligheten og verdiene gaar ellers i klartekst over et nett.
 * Kontrollen ligger HER (ikke i den delte `normalizeBaseUrl`, som andre connectorer bruker med sin egen atferd). `normalizeBaseUrl` har allerede avvist brukerinfo, sti og query.
 */
function transportAllowed(baseUrl: string): boolean {
  if (baseUrl.startsWith("https://")) return true;
  const host = baseUrl.replace(/^http:\/\//, "").replace(/:\d{1,5}$/, "");
  // `localhost` er et enkelt-ords navn og dekkes av den siste regelen (en egen klausul ville vaert redundant).
  return /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(host) || /^[A-Za-z][A-Za-z0-9-]*$/.test(host);
}
/** Nøkkelnavn i et svar vi skal GJENGI (ikke bare slå opp): løsere enn registerets mønster, slik at en fremmed nøkkel i en registrert mappe vises som orphan i stedet for å bli skjult. */
const LISTED_NAME = /^[A-Za-z0-9_.-]{1,200}$/;

export type InfisicalPlatformCapabilityStatus = "IMPLEMENTED" | "PARTIAL" | "DEFERRED";
export interface InfisicalPlatformCapability {
  capability: string;
  status: InfisicalPlatformCapabilityStatus;
  risk: "A" | "B" | "C" | "D" | "-";
  verification: "VERIFIED_OFFICIAL_SEARCH_SNIPPET" | "unverified" | "n/a";
  note: string;
}

/**
 * D-41-matrise (regel 11): bygget, delvis bygget eller eksplisitt DEFERRED med begrunnelse - aldri stille utelatt. `risk` = risikoklassen (A-D styrer HVORDAN handlingen utføres, aldri OM eieren har kapabiliteten).
 * `verification` er ærlig: `VERIFIED_OFFICIAL_SEARCH_SNIPPET` = bekreftet i et søkesammendrag av offisiell dokumentasjon (ikke lest direkte: infisical.com er ikke nåbar fra byggemaskinen); `unverified` = antatt.
 */
export const INFISICAL_PLATFORM_CAPABILITIES: readonly InfisicalPlatformCapability[] = [
  {
    capability: "Innlogging (universal auth, POST /api/v1/auth/universal-auth/login)", status: "IMPLEMENTED", risk: "-", verification: "VERIFIED_OFFICIAL_SEARCH_SNIPPET",
    note: "endepunkt og felt (clientId + clientSecret -> accessToken, expiresIn) bekreftet i søkesammendrag; kroppsformat (JSON vs skjema) og standard-TTL er IKKE bekreftet (repoets tenant-leser bruker JSON); token kun i minnet, single-flight, 401 gir EN ny innlogging"
  },
  {
    capability: "Lese verdi (GET /api/v3/secrets/raw/{navn})", status: "IMPLEMENTED", risk: "D", verification: "unverified",
    note: "v3 raw er deprecated i dokumentasjonen men er endepunktet repoet bruker (WP-E1); secretPath-parameteren og skjult-plassholderen (secretValueHidden / <hidden-by-infisical>) er ikke bekreftet mot en ekte instans - plassholderen leveres aldri som verdi (forbidden)"
  },
  {
    capability: "Inspisere metadata (nøkkel, tidsstempler)", status: "IMPLEMENTED", risk: "A", verification: "unverified",
    note: "samme endepunkt med viewSecretValue=false (nyere versjoner maskerer, eldre ignorerer parameteren - verdien kopieres uansett aldri videre); feltvis hvitliste (nøkkel, versjon, createdAt, updatedAt)"
  },
  {
    capability: "Liste nøkler i en mappe (ikke-rekursivt)", status: "IMPLEMENTED", risk: "A", verification: "unverified",
    note: "GET /api/v3/secrets/raw med secretPath, viewSecretValue=false, recursive=false; avkortes ved 500 (truncated), ugyldige navn telles (skipped); en mappe som ikke finnes lister som tom"
  },
  {
    capability: "Helsesjekk (innlogging + liste av rotmappen)", status: "IMPLEMENTED", risk: "A", verification: "n/a",
    note: "verifiserer identitet, prosjekt, miljø og listerettighet uten å lese en verdi; et miljø som ikke finnes i prosjektet gir http_error (ikke en stille ok)"
  },
  {
    capability: "Skrive/oppdatere verdi (upsert: PATCH, POST ved 404)", status: "IMPLEMENTED", risk: "D", verification: "unverified",
    note: "KUN bibliotek (WritablePlatformSecretProvider): ingen CLI-kommando skriver verdier - verdiflytting er eierens handling (BLOCKED_EXTERNAL); mappen må finnes; en 5xx på mutasjon gjentas aldri; verdien logges/auditeres aldri"
  },
  {
    capability: "Slette hemmelighet", status: "DEFERRED", risk: "-", verification: "n/a",
    note: "destruktiv uten verdi-fri gjenopprettingsvei (verdien kan ikke snapshottes uten å lese den); avventer MC9 og klasse D-porten med to-person-review"
  },
  {
    capability: "Rotasjon (konfigurasjon, utløsing, status via Secret Rotation V2)", status: "DEFERRED", risk: "-", verification: "unverified",
    note: "D-MC-36: ingen blind kalenderrotasjon for special; Secret Rotation er betalt tier (ikke verifisert); leveringsvei til EV-17 er den rene kontrakten i registeret (wiring DEFERRED til MC9)"
  },
  {
    capability: "Provisjonering (prosjekter, miljøer, maskinidentiteter, medlemskap, roller)", status: "DEFERRED", risk: "-", verification: "unverified",
    note: "BLOCKED_EXTERNAL: eieren oppretter et SEPARAT plattform-prosjekt, miljøer og en maskinidentitet med minst mulig rettighet (kun describeSecret frem til MC9 kobler verdilesing, deretter readValue; secretPath-betingelser) - se runbook; automatisering krever en eierprivilegert identitet plattform-leseren bevisst ikke får"
  },
  {
    capability: "v4-endepunkter (GET /api/v4/secrets/{navn})", status: "DEFERRED", risk: "-", verification: "unverified",
    note: "v3 raw er deprecated; v4-queryparametre er ikke bekreftet - migrering er en egen oppgave når en ekte instans kan verifiseres"
  },
  {
    capability: "Hemmelighetsversjoner, snapshots og rollback", status: "DEFERRED", risk: "-", verification: "unverified",
    note: "plan-/lisensbegrenset og ikke verifisert mot instansen"
  },
  {
    capability: "Opprette/slette mapper (folders)", status: "DEFERRED", risk: "-", verification: "unverified",
    note: "mappen må finnes før skriving (eierens oppsett i runbooken)"
  },
  {
    capability: "Rekursiv oppramsing av ukjente mapper", status: "DEFERRED", risk: "-", verification: "unverified",
    note: "semantikken til recursive er ikke verifisert; orphan-sjekken dekker registrerte mapper + roten"
  }
];

// ------------------------------------------------------------------------------------------------------------------------------------------------ konfigurasjon

export interface InfisicalPlatformConfig {
  /** Opprinnelsen (`http(s)://vert[:port]`). */
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  projectId: string;
  /** Det ENE miljøet instansen er bundet til; også Infisical-miljøets slug (antakelse A: slug = plattformmiljøets navn). */
  environment: PlatformEnvironment;
}

export type InfisicalPlatformConfigResult = { ok: true; config: InfisicalPlatformConfig } | { ok: false; problems: string[] };

/**
 * Plattformens EGEN Infisical-konfig fra miljøet. Ingen standardverdier (miljøet har INGEN default og faller aldri tilbake til tenant-hvelvets `INFISICAL_ENV`); et TOMT felt (uutfylt `.env`-linje) er IKKE satt (D-236).
 * Resultatet er en liste FASTE KODER (`<NAVN>:missing|invalid|equals_tenant_vault`) - aldri en verdi. Tenant-hvelvets `INFISICAL_PROJECT_ID`/`INFISICAL_CLIENT_ID`/`INFISICAL_CLIENT_SECRET` leses kun for å AVVISE sammenfall.
 */
export function platformVaultConfigFromEnv(env: Record<string, string | undefined>): InfisicalPlatformConfigResult {
  const problems: string[] = [];
  const read = (name: string): string => (env[name] ?? "").trim();
  const url = read("INFISICAL_PLATFORM_URL");
  const clientId = read("INFISICAL_PLATFORM_CLIENT_ID");
  const clientSecret = read("INFISICAL_PLATFORM_CLIENT_SECRET");
  const projectId = read("INFISICAL_PLATFORM_PROJECT_ID");
  const environment = read("INFISICAL_PLATFORM_ENV");
  let baseUrl = "";
  if (url === "") problems.push("INFISICAL_PLATFORM_URL:missing");
  else {
    try {
      baseUrl = normalizeBaseUrl(url, SERVICE);
      if (!transportAllowed(baseUrl)) problems.push("INFISICAL_PLATFORM_URL:insecure_http");
    } catch {
      problems.push("INFISICAL_PLATFORM_URL:invalid");
    }
  }
  if (clientId === "") problems.push("INFISICAL_PLATFORM_CLIENT_ID:missing");
  else if (!CLIENT_ID_SHAPE.test(clientId)) problems.push("INFISICAL_PLATFORM_CLIENT_ID:invalid");
  if (clientSecret === "") problems.push("INFISICAL_PLATFORM_CLIENT_SECRET:missing");
  else if (!CLIENT_SECRET_SHAPE.test(clientSecret)) problems.push("INFISICAL_PLATFORM_CLIENT_SECRET:invalid");
  if (projectId === "") problems.push("INFISICAL_PLATFORM_PROJECT_ID:missing");
  else if (!PROJECT_ID_SHAPE.test(projectId)) problems.push("INFISICAL_PLATFORM_PROJECT_ID:invalid");
  if (environment === "") problems.push("INFISICAL_PLATFORM_ENV:missing");
  else if (!(PLATFORM_ENVIRONMENTS as readonly string[]).includes(environment)) problems.push("INFISICAL_PLATFORM_ENV:invalid");
  // SEPARAT fra tenant-hvelvet: samme prosjekt/identitet ville gjort plattformhemmeligheter lesbare for (og delt med) tenant-leseren.
  if (projectId !== "" && projectId === read("INFISICAL_PROJECT_ID")) problems.push("INFISICAL_PLATFORM_PROJECT_ID:equals_tenant_vault");
  if (clientId !== "" && clientId === read("INFISICAL_CLIENT_ID")) problems.push("INFISICAL_PLATFORM_CLIENT_ID:equals_tenant_vault");
  if (clientSecret !== "" && clientSecret === read("INFISICAL_CLIENT_SECRET")) problems.push("INFISICAL_PLATFORM_CLIENT_SECRET:equals_tenant_vault");
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, config: { baseUrl, clientId, clientSecret, projectId, environment: environment as PlatformEnvironment } };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ feilklassifisering

/**
 * Enhver kastet feil fra transportlaget -> en FAST kode. Meldingen leses aldri videre (den kan sitere klienthemmeligheten/tokenet fra leverandøren): kun feilens TYPE og HTTP-statusen avgjør.
 */
export function classifyPlatformVaultError(err: unknown): PlatformVaultFailure {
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

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: PlatformVaultFailure };

const unavailable = (reason: PlatformVaultFailure): { status: "unavailable"; reason: PlatformVaultFailure } => ({ status: "unavailable", reason });

export interface InfisicalPlatformOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ provider

export class InfisicalPlatformSecretProvider implements WritablePlatformSecretProvider {
  readonly name = "infisical-platform";
  readonly environment: PlatformEnvironment;
  health: PlatformVaultHealth = "unknown";
  private readonly baseUrl: string;
  private readonly clientId: string;
  // Klienthemmelighet og token er ES-#private (fiks-runde 1, B-L10): de er ikke enumerable, ikke i JSON.stringify, ikke i util.inspect og ikke nåbare via refleksjon.
  readonly #clientSecret: string;
  private readonly projectId: string;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;
  private readonly nowFn: () => number;
  #token: { value: string; expiresAt: number } | null = null;
  private loginInflight: Promise<Outcome<string>> | null = null;

  constructor(config: InfisicalPlatformConfig, options: InfisicalPlatformOptions = {}) {
    // En håndbygd konfig kan ikke omgå miljø-/form-sjekkene (samme regler som `platformVaultConfigFromEnv`).
    let baseUrl = "";
    try {
      baseUrl = normalizeBaseUrl(config?.baseUrl, SERVICE);
    } catch {
      throw new Error("infisical_platform_config_invalid");
    }
    if (!transportAllowed(baseUrl)) throw new Error("infisical_platform_config_invalid");
    if (
      typeof config.clientId !== "string" || !CLIENT_ID_SHAPE.test(config.clientId) || typeof config.clientSecret !== "string" || !CLIENT_SECRET_SHAPE.test(config.clientSecret) ||
      typeof config.projectId !== "string" || !PROJECT_ID_SHAPE.test(config.projectId) || !(PLATFORM_ENVIRONMENTS as readonly string[]).includes(config.environment)
    ) throw new Error("infisical_platform_config_invalid");
    this.baseUrl = baseUrl;
    this.clientId = config.clientId;
    this.#clientSecret = config.clientSecret;
    this.projectId = config.projectId;
    this.environment = config.environment;
    this.sleep = options.sleep;
    this.nowFn = options.now ?? Date.now;
  }

  /** Serialisering/utskrift gir aldri hemmeligheter: kun navn, miljoe og helse (B-L10). */
  toJSON(): { name: string; environment: PlatformEnvironment; health: PlatformVaultHealth } {
    return { name: this.name, environment: this.environment, health: this.health };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `InfisicalPlatformSecretProvider<${this.environment}, ${this.health}>`;
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- helse

  /** Helsen følger leverandørens svar: et svar (også 404/403) er `healthy`; nett-/auth-/svarfeil er `unavailable`. Lokale avvisninger (lokator, miljø, verdi) rører ikke helsen. */
  private noteHealth(reason: PlatformVaultFailure | null): void {
    this.health = reason === null || reason === "forbidden" ? "healthy" : "unavailable";
  }

  private down(reason: PlatformVaultFailure): { status: "unavailable"; reason: PlatformVaultFailure } {
    this.noteHealth(reason);
    return unavailable(reason);
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- autentisering

  private async login(): Promise<Outcome<string>> {
    try {
      const res = await jsonRequest({
        service: SERVICE, method: "POST", url: `${this.baseUrl}/api/v1/auth/universal-auth/login`, body: { clientId: this.clientId, clientSecret: this.#clientSecret },
        secrets: [this.#clientSecret, this.clientId], acceptStatus: [400, 401, 403], ...(this.sleep ? { sleep: this.sleep } : {})
      });
      if (!res.ok) return { ok: false, reason: "auth_failed" };
      const body = isObj(res.json) ? res.json : {};
      const accessToken = body["accessToken"];
      if (typeof accessToken !== "string" || !TOKEN_SHAPE.test(accessToken)) return { ok: false, reason: "invalid_response" };
      const expiresIn = numOrNull(body["expiresIn"]) ?? 600;
      // Fornyes i god tid (60 s margin) og aldri lenger enn en time uansett hva serveren lover; ukjent levetid = 10 minutter (aldri et evig token).
      this.#token = { value: accessToken, expiresAt: this.nowFn() + Math.max(30, Math.min(expiresIn, 3600) - 60) * 1000 };
      return { ok: true, value: accessToken };
    } catch (err) {
      return { ok: false, reason: classifyPlatformVaultError(err) };
    }
  }

  /** Innlogging med single-flight: samtidige kall deler ÉN innlogging; en mislykket innlogging nullstilles slik at neste kall prøver på nytt. `failed` = tokenet som nettopp ga 401 (kastes kun hvis det fortsatt er det som er cachet). */
  private ensureToken(failed?: string): Promise<Outcome<string>> {
    if (failed !== undefined && this.#token?.value === failed) this.#token = null;
    if (this.#token !== null && this.#token.expiresAt > this.nowFn()) return Promise.resolve({ ok: true, value: this.#token.value });
    if (this.loginInflight === null) {
      const attempt = this.login();
      this.loginInflight = attempt;
      const clear = (): void => { if (this.loginInflight === attempt) this.loginInflight = null; };
      void attempt.then(clear, clear);
    }
    return this.loginInflight;
  }

  /** Autentisert kall; ved 401 forkastes tokenet og det logges inn på nytt ÉN gang (en utløpt/tilbakekalt maskin-token er normalt). Vedvarende 401 er `auth_failed`. */
  private async authed(req: { method: "GET" | "POST" | "PATCH"; path: string; query?: Record<string, string>; body?: unknown; accept: readonly number[] }): Promise<Outcome<JsonResponse>> {
    const qs = new URLSearchParams(Object.entries(req.query ?? {}).sort(([a], [b]) => a.localeCompare(b))).toString();
    const url = `${this.baseUrl}${req.path}${qs.length > 0 ? `?${qs}` : ""}`;
    let used: string | undefined;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const token = await this.ensureToken(used);
      if (!token.ok) return token;
      used = token.value;
      try {
        const res = await jsonRequest({
          service: SERVICE, method: req.method, url, headers: { authorization: `Bearer ${token.value}` }, ...(req.body !== undefined ? { body: req.body } : {}),
          secrets: [this.#clientSecret, token.value], acceptStatus: [401, ...req.accept], ...(this.sleep ? { sleep: this.sleep } : {})
        });
        if (res.status === 401) {
          if (attempt === 1) continue;
          return { ok: false, reason: "auth_failed" };
        }
        return { ok: true, value: res };
      } catch (err) {
        return { ok: false, reason: classifyPlatformVaultError(err) };
      }
    }
    return { ok: false, reason: "auth_failed" };
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- hjelpere

  /** `null` = lokatoren er gyldig og for dette miljøet; ellers feilkoden. Skjer FØR noe nettverkskall. */
  private rejectLocator(locator: unknown): PlatformVaultFailure | null {
    if (!isObj(locator) || typeof locator["path"] !== "string" || typeof locator["key"] !== "string" || typeof locator["environment"] !== "string") return "invalid_locator";
    if (locator["environment"] !== this.environment) return "environment_mismatch";
    if (!VAULT_PATH_RE.test(locator["path"]) || !VAULT_KEY_RE.test(locator["key"])) return "invalid_locator";
    return null;
  }

  private rejectFolder(environment: unknown, path: unknown): PlatformVaultFailure | null {
    if (typeof environment !== "string" || typeof path !== "string") return "invalid_locator";
    if (environment !== this.environment) return "environment_mismatch";
    return VAULT_PATH_RE.test(path) ? null : "invalid_locator";
  }

  private scope(path: string): Record<string, string> {
    return { workspaceId: this.projectId, environment: this.environment, secretPath: path };
  }

  /** Feltvis hvitliste av et secret-objekt: aldri `secretValue`, kommentar, tagger eller noe annet. */
  private metadataOf(raw: unknown, path: string, key: string): PlatformSecretMetadata {
    const o = isObj(raw) ? raw : {};
    return { path, key, version: numOrNull(o["version"]), created_at: vendorTimestamp(o["createdAt"]), updated_at: vendorTimestamp(o["updatedAt"]) };
  }

  /**
   * Svarets omfang (fiks-runde 1, B-L8): finnes feltene `environment`/`workspace`/`workspaceId`/`projectId`/`secretPath` i svaret, MAA de vaere lik det som ble forespurt (en prod-bundet provider godtar aldri et svar for et annet
   * miljoe/prosjekt/mappe: parameternavnene er `unverified`, og svaret er den eneste sperren mot at leverandoeren velger et annet omfang). Manglende felt er ikke et avvik (formen er ikke bekreftet).
   */
  private inScope(secret: Record<string, unknown>, path: string): boolean {
    const same = (value: unknown, expected: string): boolean => value === undefined || value === null || value === expected;
    return same(secret["environment"], this.environment) && same(secret["workspace"], this.projectId) && same(secret["workspaceId"], this.projectId) && same(secret["projectId"], this.projectId) && same(secret["secretPath"], path);
  }

  /** Utpakker `{secret: {...}}` for NØYAKTIG den forespurte nøkkelen OG det forespurte omfanget (ellers `null`). */
  private secretOf(res: JsonResponse, key: string, path: string): Record<string, unknown> | null {
    const secret = isObj(res.json) && isObj(res.json["secret"]) ? res.json["secret"] : null;
    return secret !== null && secret["secretKey"] === key && this.inScope(secret, path) ? secret : null;
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------------- port

  async read(locator: PlatformSecretLocator): Promise<PlatformSecretReadResult> {
    const rejected = this.rejectLocator(locator);
    if (rejected !== null) return unavailable(rejected);
    const res = await this.authed({ method: "GET", path: `/api/v3/secrets/raw/${encodeURIComponent(locator.key)}`, query: { ...this.scope(locator.path), expandSecretReferences: "false" }, accept: [403, 404] });
    if (!res.ok) return this.down(res.reason);
    if (res.value.status === 403) return this.down("forbidden");
    this.noteHealth(null);
    if (res.value.status === 404) return { status: "absent" };
    const secret = this.secretOf(res.value, locator.key, locator.path);
    if (secret === null) return this.down("invalid_response");
    // Identiteten kan se at hemmeligheten finnes men ikke lese VERDIEN: plassholderen er ALDRI en verdi.
    if (secret["secretValueHidden"] === true || secret["secretValue"] === HIDDEN_PLACEHOLDER) return this.down("forbidden");
    const value = secret["secretValue"];
    if (typeof value !== "string") return this.down("invalid_response");
    // En tom streng er aldri en gyldig credential (D-236): behandles som ikke satt.
    return value === "" ? { status: "absent" } : { status: "found", value };
  }

  async inspect(locator: PlatformSecretLocator): Promise<PlatformSecretInspectResult> {
    const rejected = this.rejectLocator(locator);
    if (rejected !== null) return unavailable(rejected);
    const res = await this.authed({
      method: "GET", path: `/api/v3/secrets/raw/${encodeURIComponent(locator.key)}`, query: { ...this.scope(locator.path), viewSecretValue: "false", expandSecretReferences: "false" }, accept: [403, 404]
    });
    if (!res.ok) return this.down(res.reason);
    if (res.value.status === 403) return this.down("forbidden");
    this.noteHealth(null);
    if (res.value.status === 404) return { status: "absent" };
    const secret = this.secretOf(res.value, locator.key, locator.path);
    if (secret === null) return this.down("invalid_response");
    return { status: "present", metadata: this.metadataOf(secret, locator.path, locator.key) };
  }

  async list(environment: PlatformEnvironment, path: string): Promise<PlatformSecretListResult> {
    const rejected = this.rejectFolder(environment, path);
    if (rejected !== null) return unavailable(rejected);
    const res = await this.authed({
      method: "GET", path: "/api/v3/secrets/raw", accept: [403, 404],
      query: { ...this.scope(path), viewSecretValue: "false", recursive: "false", include_imports: "false", expandSecretReferences: "false" }
    });
    if (!res.ok) return this.down(res.reason);
    if (res.value.status === 403) return this.down("forbidden");
    this.noteHealth(null);
    // En mappe som ikke finnes lister som tom; et feil prosjekt/miljø fanges av `check()` (rotlisten).
    if (res.value.status === 404) return { status: "ok", secrets: [], truncated: false, skipped: 0 };
    const rows = isObj(res.value.json) && Array.isArray(res.value.json["secrets"]) ? res.value.json["secrets"] : null;
    if (rows === null) return this.down("invalid_response");
    const valid: PlatformSecretMetadata[] = [];
    let skipped = 0;
    for (const row of rows) {
      const key = isObj(row) ? row["secretKey"] : null;
      // En rad for et annet omfang enn forespurt (miljoe/prosjekt/mappe) telles som hoppet over, aldri gjengitt som om den hoerte til mappen.
      if (typeof key === "string" && LISTED_NAME.test(key) && isObj(row) && this.inScope(row, path)) valid.push(this.metadataOf(row, path, key));
      else skipped += 1;
    }
    valid.sort((a, b) => a.key.localeCompare(b.key));
    return { status: "ok", secrets: valid.slice(0, MAX_LISTED), truncated: valid.length > MAX_LISTED, skipped };
  }

  async check(): Promise<{ status: "ok" } | { status: "unavailable"; reason: PlatformVaultFailure }> {
    const res = await this.authed({
      method: "GET", path: "/api/v3/secrets/raw", accept: [403, 404],
      query: { ...this.scope("/"), viewSecretValue: "false", recursive: "false", include_imports: "false", expandSecretReferences: "false" }
    });
    if (!res.ok) return this.down(res.reason);
    if (res.value.status === 403) return this.down("forbidden");
    // Roten finnes alltid i et eksisterende prosjekt/miljø: 404 her betyr feil prosjekt eller et miljø som ikke finnes (ikke en stille ok).
    if (res.value.status === 404) return this.down("http_error");
    this.noteHealth(null);
    return { status: "ok" };
  }

  async write(locator: PlatformSecretLocator, value: string): Promise<PlatformSecretWriteResult> {
    const rejected = this.rejectLocator(locator);
    if (rejected !== null) return unavailable(rejected);
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE_CHARS) return unavailable("invalid_value");
    const path = `/api/v3/secrets/raw/${encodeURIComponent(locator.key)}`;
    const body = { workspaceId: this.projectId, environment: this.environment, secretPath: locator.path, secretValue: value, type: "shared" };
    // Upsert: PATCH (eksisterende) FØRST, POST kun på 404. En 5xx på en mutasjon gjentas aldri (bivirkningen kan ha skjedd).
    let res = await this.authed({ method: "PATCH", path, body, accept: [403, 404] });
    if (res.ok && res.value.status === 404) res = await this.authed({ method: "POST", path, body, accept: [403, 404] });
    if (!res.ok) return this.down(res.reason);
    if (res.value.status === 403) return this.down("forbidden");
    // POST 404 = mappen/miljøet finnes ikke: ikke noe skrevet.
    if (res.value.status === 404) return this.down("http_error");
    this.noteHealth(null);
    // 2xx er beviset på at leverandøren AKSEPTERTE mutasjonen; en uforståelig svarkropp gir ukjente metadata (null), ikke en feil som innbyr til gjentakelse.
    return { status: "written", metadata: this.metadataOf(this.secretOf(res.value, locator.key, locator.path), locator.path, locator.key) };
  }
}
