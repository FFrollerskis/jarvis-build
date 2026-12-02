import { createHash } from "node:crypto";
import { canonicalStringify, type JsonValue } from "@jarvis/contracts";
import { ExpertPackSchema, type ExpertPack } from "./pack-schema.ts";

/**
 * WP-EX0a (K2, X09/X16): uforanderlig versjons-ID = innholdshash. SHA-256 over KANONISK JSON:
 *  - nøkler sorteres rekursivt (gjenbruker `canonicalStringify` fra contracts - ingen egen sorteringskopi),
 *  - alle strenger og nøkler Unicode-normaliseres til NFC (sammensatt og oppløst `é` er samme innhold),
 *  - tall: kun endelige; `-0` blir `0`; heltall maa vaere trygge (en tapt presisjon ville gitt samme ID for ulikt innhold),
 *  - `undefined`-egenskaper regnes som fraværende (som en valgfri nøkkel), men `undefined` i en liste, funksjoner, `Map`/`Set`/`Date`/`bigint` og klasseinstanser avvises,
 *  - løse surrogater (ugyldig Unicode) avvises, og to nøkler som blir like etter normalisering avvises (tvetydig),
 *  - sykler og dybde over 64 avvises.
 * Samme innhold gir samme ID; enhver endring gir ny ID. ID-en er et FUNKSJON av innholdet: den er aldri en del av innholdet (se `previous_version_id` for lenking).
 */
export type CanonErrorCode = "non_finite_number" | "unsafe_integer" | "lone_surrogate" | "undefined_in_array" | "unsupported_type" | "key_collision" | "cycle" | "too_deep";

export class CanonicalizationError extends Error {
  constructor(
    readonly code: CanonErrorCode,
    readonly path: string,
    message?: string
  ) {
    super(message ?? `${code} at ${path === "" ? "<root>" : path}`);
    this.name = "CanonicalizationError";
  }
}

const MAX_DEPTH = 64;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function normString(value: string, path: string): string {
  if (LONE_SURROGATE.test(value)) throw new CanonicalizationError("lone_surrogate", path);
  return value.normalize("NFC");
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function normalize(value: unknown, path: string, depth: number, stack: Set<object>): JsonValue {
  if (depth > MAX_DEPTH) throw new CanonicalizationError("too_deep", path);
  if (value === null) return null;
  switch (typeof value) {
    case "string":
      return normString(value, path);
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalizationError("non_finite_number", path);
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new CanonicalizationError("unsafe_integer", path);
      return Object.is(value, -0) ? 0 : value;
    case "object":
      break;
    default:
      throw new CanonicalizationError("unsupported_type", path, `unsupported_type ${typeof value} at ${path === "" ? "<root>" : path}`);
  }
  const obj = value as object;
  if (stack.has(obj)) throw new CanonicalizationError("cycle", path);
  stack.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: JsonValue[] = [];
      for (let i = 0; i < obj.length; i++) {
        const item: unknown = obj[i];
        const here = path === "" ? String(i) : `${path}.${i}`;
        if (item === undefined) throw new CanonicalizationError("undefined_in_array", here);
        out.push(normalize(item, here, depth + 1, stack));
      }
      return out;
    }
    if (!isPlainObject(obj)) throw new CanonicalizationError("unsupported_type", path, `unsupported_type non-plain object at ${path === "" ? "<root>" : path}`);
    const out: { [key: string]: JsonValue } = Object.create(null) as { [key: string]: JsonValue };
    for (const rawKey of Object.keys(obj)) {
      const v = (obj as Record<string, unknown>)[rawKey];
      if (v === undefined) continue;
      const here = path === "" ? rawKey : `${path}.${rawKey}`;
      const key = normString(rawKey, here);
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new CanonicalizationError("key_collision", here);
      out[key] = normalize(v, here, depth + 1, stack);
    }
    return out;
  } finally {
    stack.delete(obj);
  }
}

/** Kanonisk JSON-tekst for en vilkaarlig JSON-verdi. Kaster `CanonicalizationError` ved alt som ikke har en entydig kanonisk form. */
export function canonicalJson(value: unknown): string {
  return canonicalStringify(normalize(value, "", 0, new Set()));
}

/** Domeneseparasjon: samme bytes hashes aldri som noe annet enn pakkeinnhold. */
export const PACK_HASH_DOMAIN = "jarvis.expertise.pack-content/v1\n";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Versjons-ID for en pakke. ALLTID via skjemaet: en pakke som ikke er validert og i kanonisk rekkefoelge faar aldri en ID (en ID er en ren funksjon av det
 * semantiske innholdet, ikke av hvordan kalleren tilfeldigvis sorterte listene). Skjemaets utdata er idempotent, saa en allerede parset pakke gir samme ID.
 * Kaster `ZodError` ved ugyldig pakke.
 */
export function versionIdOfPack(pack: ExpertPack): string {
  return versionIdOf(pack);
}

/** Validerer (kaster `ZodError` ved ugyldig pakke) og beregner versjons-ID. En ugyldig pakke har aldri en ID. */
export function versionIdOf(input: unknown): string {
  return `exv1_${sha256Hex(PACK_HASH_DOMAIN + canonicalPackJson(input))}`;
}

/**
 * Den kanoniske tekstformen av en pakke (validert, kanonisk rekkefoelge, NFC, sorterte noekler): det SOM HASHES, og det registeret boer lagre, saa lagret innhold og ID aldri kan
 * komme fra hverandre (to byte-ulike men likeverdige pakker lagres som samme bytes). Kaster `ZodError` ved ugyldig pakke.
 */
export function canonicalPackJson(input: unknown): string {
  return canonicalJson(ExpertPackSchema.parse(input));
}
