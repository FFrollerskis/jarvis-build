import { randomBytes } from "node:crypto";
import { SECRET_REF_ID_RE } from "@jarvis/contracts";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Ugjennomsiktig, stabil `secret_ref_id`: `sref_` + base32 (a-z, 2-7, uten padding) av 16 TILFELDIGE byte (128 bit -> 26 tegn). ALDRI utledet av verdien, lokatoren, tenanten eller et navn: to refs for samme hemmelighet får ulike id-er.
 * `bytes` kan oppgis av tester; i drift hentes de fra operativsystemets kryptografiske kilde.
 */
export function newSecretRefId(bytes: Uint8Array = randomBytes(16)): string {
  if (bytes.length !== 16) throw new Error("secret_ref_id_needs_16_bytes");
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
  const id = `sref_${out}`;
  if (!SECRET_REF_ID_RE.test(id)) throw new Error("secret_ref_id_shape");
  return id;
}
