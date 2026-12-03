import { createHash, randomBytes } from "node:crypto";

/**
 * WP-MC1a K2: PKCE (RFC 7636) - KUN `S256`. Metoden `plain` finnes ikke i denne koden (ingen parameter, ingen konstant, ingen gren): en nedgradering er ikke et valg noen kan gjøre ved en feil.
 * `code_verifier` er 48 tilfeldige byte -> 64 tegn base64url (RFC 7636 §4.1 krever 43-128 tegn fra det ubeskyttede alfabetet) med full entropi (384 bit, langt over kravet på 256 bit).
 */
export const PKCE_METHOD = "S256" as const;

export function generateCodeVerifier(random: (size: number) => Buffer = randomBytes): string {
  return random(48).toString("base64url");
}

export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest().toString("base64url");
}

/** 256 bit tilfeldighet som base64url - brukes til `state` og `nonce`. */
export function generateOpaqueToken(random: (size: number) => Buffer = randomBytes): string {
  return random(32).toString("base64url");
}
