import { randomBytes } from "node:crypto";
import { CONNECTION_ID_RE, PROVIDER_VERIFICATION_ID_RE } from "@jarvis/contracts";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Base32 (a-z, 2-7, uten padding) av nøyaktig 16 byte = 26 tegn. */
function base32Of16(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new Error("connection_id_needs_16_bytes");
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/**
 * Ugjennomsiktig, stabil `connection_id`: `conn_` + base32 av 16 TILFELDIGE byte (128 bit -> 26 tegn). ALDRI utledet av tenanten, connectoren, en label eller en hemmelighet: to tilkoblinger til samme konto får ulike id-er.
 * `bytes` kan oppgis av tester; i drift hentes de fra operativsystemets kryptografiske kilde.
 */
export function newConnectionId(bytes: Uint8Array = randomBytes(16)): string {
  const id = `conn_${base32Of16(bytes)}`;
  if (!CONNECTION_ID_RE.test(id)) throw new Error("connection_id_shape");
  return id;
}

/** Samme form for en provider-verifisering: `pver_` + 26 tegn. */
export function newProviderVerificationId(bytes: Uint8Array = randomBytes(16)): string {
  const id = `pver_${base32Of16(bytes)}`;
  if (!PROVIDER_VERIFICATION_ID_RE.test(id)) throw new Error("provider_verification_id_shape");
  return id;
}
