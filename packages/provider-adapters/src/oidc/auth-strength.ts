import type { AuthStrengthPolicy, AuthStrengthRule, IdpAuthStrength } from "@jarvis/contracts";

/**
 * WP-MC1a K3: `acr`/`amr` -> autentiseringsstyrke. Ren funksjon over en konfigurerbar tabell (`AuthStrengthPolicy`). Resultatet er `active` når MINST ÉN regel treffer (ELLER mellom regler; OG mellom en
 * regels betingelser), ellers `passive`. Returtypen `IdpAuthStrength` har ikke verdien `signed`: en OIDC-innlogging kan aldri oppnå enhetssignert styrke, uansett hva tabellen eller IdP-en påstår.
 * Verdiene sammenlignes EKSAKT (store/små bokstaver teller; ingen normalisering som kan la en løs tabell treffe mer enn eieren mente).
 */
export interface AuthenticationClaims {
  acr?: string;
  amr?: readonly string[];
}

function ruleMatches(rule: AuthStrengthRule, claims: AuthenticationClaims): boolean {
  const amr = claims.amr ?? [];
  if (rule.acr !== undefined && (claims.acr === undefined || !rule.acr.includes(claims.acr))) return false;
  if (rule.amr_all !== undefined && !rule.amr_all.every((value) => amr.includes(value))) return false;
  if (rule.amr_any !== undefined && !rule.amr_any.some((value) => amr.includes(value))) return false;
  // En regel uten betingelser treffer aldri (skjemaet avviser den, og dette er siste forsvar): ellers ville en tom regel gitt `active` til alle.
  return rule.acr !== undefined || rule.amr_all !== undefined || rule.amr_any !== undefined;
}

export function mapAuthStrength(claims: AuthenticationClaims, policy: AuthStrengthPolicy): IdpAuthStrength {
  return policy.active.some((rule) => ruleMatches(rule, claims)) ? "active" : "passive";
}
