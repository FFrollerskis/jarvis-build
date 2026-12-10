import { CapabilityRegistryError } from "./errors.ts";

/**
 * WP-EV18 (fiks-runde 1, A-L4): KANONISK JSON-tekst for registerets egen lagring (spesifikasjon, bevis, baseline-digest, drift-nøkkel). Nøkler sorteres på UTF-16-kodeenheter, ingen blanke, og `undefined` følger `JSON.stringify`:
 * en nøkkel hvis verdi er `undefined` utelates (aldri teksten `undefined`, som ikke er gyldig JSON og ga ulik hash i TypeScript og SQL), og `undefined` i en liste blir `null`. Funksjoner, symboler, `bigint` og ikke-endelige tall avvises
 * (`spec_invalid`). For definerte verdier er resultatet byte-likt `canonicalStringify` i kontraktene; den delte funksjonen er bevisst IKKE endret (den er pinnet uendret fordi signerte godkjenninger og lagrede hasher bygger på den).
 */
const MAX_DEPTH = 64;

function write(value: unknown, depth: number): string | undefined {
  if (depth > MAX_DEPTH) throw new CapabilityRegistryError("spec_invalid", "too_deep");
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new CapabilityRegistryError("spec_invalid", "not_json");
      return JSON.stringify(value);
    case "undefined":
      return undefined;
    case "object":
      break;
    default:
      throw new CapabilityRegistryError("spec_invalid", "not_json");
  }
  if (Array.isArray(value)) return `[${value.map((item) => write(item, depth + 1) ?? "null").join(",")}]`;
  const entries: string[] = [];
  for (const key of Object.keys(value as object).sort()) {
    const text = write((value as Record<string, unknown>)[key], depth + 1);
    if (text !== undefined) entries.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${entries.join(",")}}`;
}

export function canonicalJson(value: unknown): string {
  const text = write(value, 0);
  if (text === undefined) throw new CapabilityRegistryError("spec_invalid", "not_json");
  return text;
}

/**
 * Svaret fra en annen komponent (aktiveringsporten) som en FRISK, ren kopi (B-L1): kun EGNE, tellbare dataegenskaper følger med (en getter leses nøyaktig én gang, og felt som bare arves fra en prototype, eller en `__proto__`-nøkkel, blir aldri
 * et felt i kopien), objekter får ingen prototype, og alt som ikke er JSON-lignende (funksjon, symbol, `bigint`, for dypt) kaster. Brukes før den strenge skjema-parsingen, så parsingen og alle senere kontroller ser nøyaktig de samme verdiene.
 */
export function plainCopy(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new CapabilityRegistryError("spec_invalid", "too_deep");
  if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value !== "object") throw new CapabilityRegistryError("spec_invalid", "not_json");
  if (Array.isArray(value)) return value.map((item) => plainCopy(item, depth + 1));
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, item] of Object.entries(value)) copy[name] = plainCopy(item, depth + 1);
  return copy;
}
