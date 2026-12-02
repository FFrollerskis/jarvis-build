import type { PlatformEnvironment } from "./types.ts";

/**
 * WP-MC5a (K4, D-MC-33): PORTEN for plattformens hvelv (`PlatformSecretProvider`). ADDITIV: rører ikke `SecretProvider`-kontrakten i tool-gateway (tenant-leseren), og en tenant-leser kan aldri brukes som en
 * plattform-leser (andre typer, egen konfigurasjon, eget prosjekt/miljoe/maskinidentitet). Leverandoeren (Infisical, D-35) ligger bak denne porten (regel 3): ingen kjernekode importerer en leverandoer-SDK.
 *
 * KONTRAKT: metodene KASTER ALDRI (de returnerer en tilstand), og en verdi finnes KUN i `read`-resultatet `found` og i `write`-argumentet - aldri i `inspect`/`list`, aldri i en feilkode, aldri i en logg.
 * Hver instans er BUNDET til ETT miljoe (HF3 ss 6.1: miljoeskillet haandheves teknisk, ikke ved konvensjon, slik at en utviklings- eller CI-prosess aldri kan faa tak i en produksjonsreferanse): en lokator for et annet miljoe avvises FOER noe nettverkskall (`environment_mismatch`).
 */
export interface PlatformSecretLocator {
  readonly environment: PlatformEnvironment;
  /** Mappen i platform-vault, f.eks. `/dns`. */
  readonly path: string;
  /** Hemmelighetens navn i vaulten (UPPER_SNAKE), f.eks. `CLOUDFLARE_API_TOKEN`. */
  readonly key: string;
}

/**
 * Lukket feilvokabular: ENESTE informasjon en feil bærer er en av disse kodene (aldri leverandørtekst, aldri en URL, aldri en verdi/token/klienthemmelighet). `forbidden` dekker også en identitet som kan se at hemmeligheten
 * finnes men ikke har lov til å lese VERDIEN (leverandørens «skjult»-plassholder blir aldri levert som en verdi).
 */
export type PlatformVaultFailure = "environment_mismatch" | "invalid_locator" | "invalid_value" | "auth_failed" | "forbidden" | "unreachable" | "http_error" | "invalid_response";

export type PlatformSecretReadResult = { status: "found"; value: string } | { status: "absent" } | { status: "unavailable"; reason: PlatformVaultFailure };

/** Metadata om en hemmelighet i vaulten (aldri verdien). Tidsstempler er rene ISO-tidsstempler eller null. */
export interface PlatformSecretMetadata {
  path: string;
  key: string;
  version: number | null;
  created_at: string | null;
  updated_at: string | null;
}

export type PlatformSecretInspectResult = { status: "present"; metadata: PlatformSecretMetadata } | { status: "absent" } | { status: "unavailable"; reason: PlatformVaultFailure };
/** `skipped` = elementer i leverandørens svar som ikke lot seg gjengi trygt (ugyldig nøkkelnavn): telles, aldri stille utelatt. `truncated` = flere enn taket (500) fantes. */
export type PlatformSecretListResult = { status: "ok"; secrets: PlatformSecretMetadata[]; truncated: boolean; skipped: number } | { status: "unavailable"; reason: PlatformVaultFailure };
export type PlatformSecretWriteResult = { status: "written"; metadata: PlatformSecretMetadata } | { status: "unavailable"; reason: PlatformVaultFailure };

/** `unknown` = ingen kall gjort ennå (en provider finnes bare med gyldig konfigurasjon; ugyldig konfigurasjon gir aldri en instans). */
export type PlatformVaultHealth = "unknown" | "healthy" | "unavailable";

export interface PlatformSecretProvider {
  readonly name: string;
  /** Det ENE miljoet denne instansen er bundet til. */
  readonly environment: PlatformEnvironment;
  /** Helsen etter siste kall. */
  readonly health: PlatformVaultHealth;
  /** Leser verdien. Kun til den som skal BRUKE den (plattform-prosessen); aldri logg, aldri til en modell. */
  read(locator: PlatformSecretLocator): Promise<PlatformSecretReadResult>;
  /** Finnes den, og hva er metadataene (versjon, endret)? Aldri verdien. */
  inspect(locator: PlatformSecretLocator): Promise<PlatformSecretInspectResult>;
  /** Nokler (kun metadata) i en mappe i dette miljoet. */
  list(environment: PlatformEnvironment, path: string): Promise<PlatformSecretListResult>;
  /** Innlogging uten aa lese noe: er identiteten gyldig og leverandoeren oppe? */
  check(): Promise<{ status: "ok" } | { status: "unavailable"; reason: PlatformVaultFailure }>;
}

/**
 * Skrivekapabilitet er et SEPARAT, opt-in grensesnitt (som `WritableSecretProvider`, D-213): en leser-kjede kan aldri skrive ved et uhell. Verdien logges/auditeres ALDRI. Bygget og testet som bibliotek (D-41),
 * men IKKE eksponert i noen CLI i denne pakken: verdiflytting er eierens handling (EXTERNAL), og en automatisert skrivevei for rot-credentials venter paa MC9/klasse D-porten.
 */
export interface WritablePlatformSecretProvider extends PlatformSecretProvider {
  write(locator: PlatformSecretLocator, value: string): Promise<PlatformSecretWriteResult>;
}

export function isWritablePlatformSecretProvider(provider: PlatformSecretProvider): provider is WritablePlatformSecretProvider {
  return typeof (provider as Partial<WritablePlatformSecretProvider>).write === "function";
}
