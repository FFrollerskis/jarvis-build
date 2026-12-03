/**
 * WP-MC1a: STRENG base64url (RFC 4648 §5 uten padding). `Buffer.from(x, "base64url")` er bevisst ikke brukt alene: den ignorerer tegn utenfor alfabetet (mellomrom, `+`, `/`, `=`, linjeskift), så to forskjellige
 * strenger kunne gitt samme bytes og en token kunne «normaliseres» forbi en sjekk. Her avvises alt utenfor alfabetet og en lengde som aldri kan være gyldig (lengde mod 4 = 1).
 */
const ALPHABET = /^[A-Za-z0-9_-]*$/;

export function b64uEncode(data: Uint8Array): string {
  return Buffer.from(data).toString("base64url");
}

/** `null` = ikke gyldig base64url. Tom streng gir en tom buffer. */
export function b64uDecode(text: unknown): Buffer | null {
  if (typeof text !== "string" || !ALPHABET.test(text) || text.length % 4 === 1) return null;
  return Buffer.from(text, "base64url");
}
