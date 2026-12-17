import { createHash } from "node:crypto";

/**
 * Kanonisk JSON for innholdsdigest og deterministisk id: sorterte nøkler, rekkefølge i lister bevart, `undefined` utelatt, kun endelige tall. Samme input gir ALLTID samme tekst (ingen klokke, ingen tilfeldighet).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non_finite_number");
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => canonicalize(v === undefined ? null : v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  throw new TypeError("unsupported_value");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Tidspunktet som ms-presis UTC (`toISOString`): samme øyeblikk gir ALLTID samme tekst, så digesten ikke avhenger av hvordan en produsent skrev klokkeslettet. */
export function normalizeIso(value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new TypeError("invalid_time");
  return new Date(ms).toISOString();
}
