/**
 * Gyldige situasjonsdomenenavn. Kontrollsenteret bygger id-er av navnet og normaliserer blanktegn, så et navn med blanktegn eller kontroll-/formateringstegn gir to ulike id-er for samme rad.
 *
 * Reglene gjelder SKRIVING av ny tilstand (autonomi-binding, domenepause, gjenoppretting). Fjerning (tilbakekall, gjenopptak) avvises ALDRI på navnet: en allerede lagret rad skal alltid kunne ryddes.
 */
export const DOMAIN_NAME_MAX_LENGTH = 100;

const FORBIDDEN_DOMAIN_CHARS = /[\s\p{Cc}\p{Cf}\p{Cs}]/u;

export function isValidDomainName(domain: string): boolean {
  return domain.length > 0 && domain.length <= DOMAIN_NAME_MAX_LENGTH && !FORBIDDEN_DOMAIN_CHARS.test(domain);
}

/** Navnet slik det vises for eieren når det er ugyldig: tegnene som ikke synes skrives ut som `<U+XXXX>`, og navnet kortes. Aldri brukt som id eller parameter. */
export function visibleDomainName(domain: string): string {
  const shown = domain.replace(new RegExp(FORBIDDEN_DOMAIN_CHARS.source, "gu"), (c) => `<U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`);
  return shown.length > 60 ? `${shown.slice(0, 60)}…` : shown;
}
