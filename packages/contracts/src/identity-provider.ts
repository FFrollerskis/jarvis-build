import { z } from "zod";
import type { AuthStrength } from "./identity.ts";

/**
 * WP-MC1a (HF3 MC-1 del a, D-MC-08/D-MC-26): PORTEN `IdentityProviderAdapter` - identitetsBEVIS fra en ekstern IdP (OIDC), aldri authority.
 *
 * ARBEIDSDELING (CLAUDE.md regel 3, D-64 `HYBRID_WITH_CLEAR_AUTHORITY`): IdP-en beviser HVEM som logget inn (`issuer` + `subject`). Jarvis' egen Postgres er den eneste kilden til hva personen KAN
 * (medlemskap, roller, limits, klasse D). Derfor har `IdentityAssertion` bevisst INGEN felt for roller, grupper, organisasjons-claims eller tenant: de leses aldri (`.strict()` avviser dem), og
 * e-post er KUN visningstekst - aldri en nøkkel for kobling. Koblingen (issuer, subject) -> person er en Jarvis-eid rad (`identity_provider_links`, migrasjon 170) som kun en autorisert aktør kan opprette.
 *
 * Porten er leverandørnøytral: kjernen importerer ingen IdP-SDK. Den generiske OIDC-implementasjonen (code + PKCE, JWKS, id_token) ligger i `@jarvis/provider-adapters`; å bytte IdP er en
 * konfigurasjonsendring pluss nye koblinger per person (ingen data tapt: koblingen er Jarvis' egen).
 */

/**
 * Autentiseringsstyrke som kan OPPNÅS via en ekstern IdP: ALDRI `signed`. `signed` betyr «bevist med enhetens Ed25519-signatur» (`ChannelSessionAuthority`/`DeviceService`) og er den ENESTE styrken
 * step-up og klasse D godtar. En OIDC-innlogging kan derfor aldri tilfredsstille step-up (SECURITY_MODEL §10): taket er en typebegrensning (kompileringstids-sjekkene under) OG en kjøretidssjekk (`IdpAuthStrengthSchema`).
 */
export const IdpAuthStrengthSchema = z.enum(["passive", "active"]);
export type IdpAuthStrength = z.infer<typeof IdpAuthStrengthSchema>;
/** Kompileringstids-bevis: hver `IdpAuthStrength` er en gyldig `AuthStrength`, men `signed` er ikke blant dem. */
const _idpStrengthIsSubset: IdpAuthStrength extends AuthStrength ? true : never = true;
const _signedNotObtainable: "signed" extends IdpAuthStrength ? never : true = true;
void _idpStrengthIsSubset;
void _signedNotObtainable;

/** Sortering: `passive` < `active`. */
export function idpAuthStrengthAtLeast(actual: IdpAuthStrength, required: IdpAuthStrength): boolean {
  const order: Record<IdpAuthStrength, number> = { passive: 0, active: 1 };
  return order[actual] >= order[required];
}

/**
 * Hva IdP-en har bevist om hvem som logget inn. ALT her er IdP-påstander (ubetrodd inntil verifisert av adapteren) og ingen av dem er authority:
 *  - `issuer` + `subject` er et UNIKT PAR: `subject` er kun unikt innenfor sin `issuer` (OIDC Core §2), så to utstedere kan ha samme `subject` uten å være samme person.
 *  - `auth_strength` kommer fra en konfigurerbar `acr`/`amr`-tabell (`AuthStrengthPolicySchema`) og er aldri sterkere enn `active`.
 *  - `email` er VISNING (kuttet, uten kontrolltegn) - aldri brukt til å finne, koble eller autorisere en person.
 */
export const IdentityAssertionSchema = z
  .object({
    issuer: z.string().min(1).max(512),
    /** OIDC Core §2: maks 255 ASCII-tegn. */
    subject: z.string().min(1).max(255),
    auth_strength: IdpAuthStrengthSchema,
    /** Tidspunktet (epoch sekunder) brukeren sist autentiserte aktivt hos IdP-en, hvis oppgitt. */
    auth_time: z.number().int().nonnegative().optional(),
    issued_at: z.number().int().nonnegative(),
    expires_at: z.number().int().positive(),
    acr: z.string().min(1).max(256).optional(),
    amr: z.array(z.string().min(1).max(64)).max(16).optional(),
    /** KUN visning. */
    email: z.string().min(3).max(320).optional(),
    email_verified: z.boolean().optional()
  })
  .strict();
export type IdentityAssertion = z.infer<typeof IdentityAssertionSchema>;

/**
 * Konfigurerbar `acr`/`amr` -> styrke-tabell. En regel treffer når ALLE oppgitte betingelser er oppfylt (OG): `acr` (en av verdiene), `amr_all` (alle verdiene finnes i `amr`), `amr_any` (minst én finnes).
 * Treffer en regel gir innloggingen `active`; ellers `passive`. Tabellen kan aldri gi `signed` (typen har ikke verdien). Minst én betingelse per regel, og en tom regel avvises (ellers ville den truffet alt).
 */
const claimValue = z.string().min(1).max(256);
export const AuthStrengthRuleSchema = z
  .object({
    acr: z.array(claimValue).min(1).max(16).optional(),
    amr_all: z.array(claimValue).min(1).max(16).optional(),
    amr_any: z.array(claimValue).min(1).max(16).optional()
  })
  .strict()
  .refine((rule) => rule.acr !== undefined || rule.amr_all !== undefined || rule.amr_any !== undefined, { message: "rule_without_condition" });
export type AuthStrengthRule = z.infer<typeof AuthStrengthRuleSchema>;

export const AuthStrengthPolicySchema = z.object({ active: z.array(AuthStrengthRuleSchema).max(32) }).strict();
export type AuthStrengthPolicy = z.infer<typeof AuthStrengthPolicySchema>;

/**
 * Standardtabellen (RFC 8176 `amr`, OpenID EAP ACR-verdier). KONSERVATIV og leverandørnøytral: kun mekanismer som i seg selv er flerfaktor/nøkkelbaserte gir `active`. Den er `NOT VERIFIED` mot en konkret IdP -
 * eieren setter tabellen etter IdP-ens egen dokumentasjon (`JARVIS_OIDC_AUTH_STRENGTH_MAP`); uten treff er styrken `passive`.
 */
export const DEFAULT_AUTH_STRENGTH_POLICY: AuthStrengthPolicy = {
  active: [{ acr: ["phr", "phrh"] }, { amr_any: ["hwk", "mfa"] }, { amr_all: ["pwd", "otp"] }]
};

/**
 * Lukket sett feilkoder fra adapteren. Kodene er MASKINKODER til revisjon og logg - aldri fritekst, aldri tokens, aldri svarkropper fra IdP-en. Mot nettleseren avsløres kun en grov kategori
 * (`idpFailureCategory`).
 */
export const IdpFailureCodeSchema = z.enum([
  "config_invalid",
  "redirect_uri_not_allowed",
  "idp_unavailable",
  "idp_timeout",
  "idp_response_invalid",
  "idp_response_too_large",
  "endpoint_not_allowed",
  "discovery_issuer_mismatch",
  "pkce_s256_unsupported",
  "callback_error",
  "callback_params_invalid",
  "callback_issuer_mismatch",
  "state_mismatch",
  "token_exchange_rejected",
  "id_token_missing",
  "id_token_malformed",
  "id_token_alg_not_allowed",
  "id_token_key_missing",
  "id_token_key_unknown",
  "id_token_signature_invalid",
  "id_token_issuer_mismatch",
  "id_token_audience_mismatch",
  "id_token_authorized_party_mismatch",
  "id_token_expired",
  "id_token_not_yet_valid",
  "id_token_issued_in_future",
  "id_token_too_old",
  "id_token_lifetime_too_long",
  "id_token_nonce_mismatch",
  "id_token_at_hash_mismatch",
  "id_token_subject_invalid",
  "id_token_auth_time_missing",
  "id_token_auth_too_old",
  "id_token_claims_invalid"
]);
export type IdpFailureCode = z.infer<typeof IdpFailureCodeSchema>;

export type IdpFailureCategory = "idp_unavailable" | "configuration" | "callback_invalid" | "token_invalid";

/** Den grove kategorien som er trygg å vise en ikke-autentisert klient (gir ingen valideringsdetaljer). */
export function idpFailureCategory(code: IdpFailureCode): IdpFailureCategory {
  switch (code) {
    case "idp_unavailable":
    case "idp_timeout":
    case "idp_response_invalid":
    case "idp_response_too_large":
      return "idp_unavailable";
    case "config_invalid":
    case "endpoint_not_allowed":
    case "discovery_issuer_mismatch":
    case "pkce_s256_unsupported":
      return "configuration";
    case "redirect_uri_not_allowed":
    case "callback_error":
    case "callback_params_invalid":
    case "callback_issuer_mismatch":
    case "state_mismatch":
      return "callback_invalid";
    default:
      return "token_invalid";
  }
}

/**
 * Hemmeligheter som hører til ÉN innloggingsforsøk (attempt). Adapteren GENERERER dem (PKCE `S256` kan ikke velges bort her) og kalleren LAGRER dem server-side (enkeltbruk, TTL, bundet til nettleseren)
 * til callback. De sendes aldri til klienten utover `state` (som IdP-en ekkoer tilbake).
 */
export interface LoginAttemptSecrets {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  createdAtMs: number;
}

export interface BeginLoginInput {
  /** Må være EKSAKT lik en oppføring i adapterens redirect-allowlist (ingen normalisering, ingen prefiks-/vertsmatch). */
  redirectUri: string;
}
export type BeginLoginResult =
  | { ok: true; authorizationUrl: string; attempt: LoginAttemptSecrets }
  | { ok: false; code: IdpFailureCode };

/** Det IdP-en sendte tilbake til callback-adressen (rå, ubetrodde strenger). `iss` er RFC 9207-parameteren. */
export interface IdpCallbackParams {
  code?: string;
  state?: string;
  error?: string;
  iss?: string;
}
export interface CompleteLoginInput {
  attempt: LoginAttemptSecrets;
  callback: IdpCallbackParams;
}
export type CompleteLoginResult =
  | { ok: true; assertion: IdentityAssertion }
  | { ok: false; code: IdpFailureCode };

/**
 * Leverandørnøytral port. Implementasjoner: generisk OIDC (`@jarvis/provider-adapters`). Ingen metode returnerer noen Jarvis-identitet, tenant eller sesjon: kun et bevis (`IdentityAssertion`)
 * som `OidcLoginService` (`@jarvis/core`) gjør om til en eksplisitt, koblet person - eller avviser.
 */
export interface IdentityProviderAdapter {
  readonly kind: "oidc";
  /** Utstederen (eksakt streng) som assertions fra denne adapteren bærer. */
  readonly issuer: string;
  beginLogin(input: BeginLoginInput): Promise<BeginLoginResult>;
  completeLogin(input: CompleteLoginInput): Promise<CompleteLoginResult>;
}
