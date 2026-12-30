import { randomBytes } from "node:crypto";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Ugjettbare id-er med 128 bits, samme form som resten av skjemaet (`tnu_`, `tcl_`, `tce_` + 26 base32-tegn). */
function opaque(prefix: string): string {
  const bytes = randomBytes(16);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return `${prefix}_${out}`;
}

export const newNumberId = (): string => opaque("tnu");
export const newCallId = (): string => opaque("tcl");
export const newEventId = (): string => opaque("tce");
