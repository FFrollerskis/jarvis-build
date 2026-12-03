import type { IdpFailureCode } from "@jarvis/contracts";

/**
 * WP-MC1a: ALLE feil i OIDC-klienten er en `IdpError` med en LUKKET maskinkode (`IdpFailureCode`). Meldingen ER koden: aldri tekst fra IdP-en, aldri et token, aldri en klienthemmelighet, aldri en URL med
 * query. Feilen kan derfor trygt logges og revideres uten redaksjon, og kjeden (`cause`) settes aldri (en underliggende fetch-feil kan inneholde adresser).
 */
export class IdpError extends Error {
  readonly code: IdpFailureCode;
  constructor(code: IdpFailureCode) {
    super(code);
    this.name = "IdpError";
    this.code = code;
  }
}

export function failureCodeOf(err: unknown): IdpFailureCode {
  return err instanceof IdpError ? err.code : "idp_unavailable";
}
