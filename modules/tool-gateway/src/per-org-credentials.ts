/**
 * WP-SECFIX3 (L4): en verdi fra per-org-hvelvet er den ENE credentialen for DEN organisasjonen. Den skal aldri overstyres av, kombineres med eller skrives tilbake til en GLOBAL konfigurasjon (eierens eget refresh-token, app-nøkkel, base-URL eller
 * leverandørkonto). Tre deler hører sammen:
 *  1. `CredentialSource` (denne filen): gatewayen sender hvor verdien kom fra (`org` = per-org-hvelvet, `legacy` = den eldre, globale leseren) i `ToolInvocationContext.credential_source`. Settes KUN når `orgSecrets` er konfigurert; uten er konteksten som på main.
 *  2. Transportene: en `org`-verdi brukes som den er (aldri en utveksling mot det globale refresh-tokenet), og en rotasjon fra en org-ref persisteres aldri (`ORG_ROTATION_NOT_PERSISTED`, logget; `oauth-refresh.ts`).
 *  3. `PER_ORG_UNSUPPORTED_CONNECTORS` (`@jarvis/contracts`, `vault-v2.ts`): connectorer der en per-org-registrering ikke kan fungere trygt FORDI transporten leser global konfig ved siden av credentialen. `vault-refs register` avviser dem.
 * Filen er ren data (ingen import), så gateway og OAuth-koden kan dele den uten sykler.
 */
export type CredentialSource = "org" | "legacy";

/** Koden som logges når en leverandør roterer et refresh-token som kom fra en org-ref: rotasjonen skrives ALDRI til det globale navnet. Aldri en tokenverdi i loggen. */
export const ORG_ROTATION_NOT_PERSISTED = "org_refresh_rotation_not_persisted";
