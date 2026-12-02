import { timingSafeEqual } from "node:crypto";

/** Konstant-tid-sammenligning av to strenger (lengden kan avsløres, innholdet ikke). Brukt for `state`, `nonce` og `at_hash`. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
