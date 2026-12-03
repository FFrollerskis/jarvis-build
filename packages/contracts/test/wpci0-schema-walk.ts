import type { z } from "zod";

/**
 * WP-CI0: STRUKTURELL «ingen felt kan bære rått innhold»-vakt. Går gjennom et Zod-skjema (v3) og melder hvert blad som kan bære fritekst eller ubegrenset data: en streng uten regex/dato OG lengdetak, et tall uten både min og max,
 * en liste uten tak, en post/ukjent/any, en `.passthrough()` under toppnivået. Brukes både på katalogens skjemaer (må gi 0 funn) og på selvtest-skjemaer (må gi funn: ellers er vakten vakuøs).
 * Leser Zods interne `_def` (stabilt i v3); en ukjent skjematype er alltid et funn (aldri en stille godkjenning).
 */
interface CheckLike {
  kind: string;
  value?: unknown;
}
interface DefLike {
  typeName?: string;
  checks?: CheckLike[];
  unknownKeys?: string;
  catchall?: { _def?: { typeName?: string } };
  shape?: () => Record<string, z.ZodTypeAny>;
  schema?: z.ZodTypeAny;
  innerType?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  maxLength?: { value: number } | null;
  options?: readonly z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny>;
}

const defOf = (schema: z.ZodTypeAny): DefLike => (schema as unknown as { _def: DefLike })._def;

/** Maks tegn et streng-blad kan ha (lengste lovlige blad er en feilkode/aktør-ref på 140). */
export const MAX_LEAF_STRING = 140;
/** Maks elementer en liste kan ha. */
export const MAX_LEAF_ARRAY = 100;

export function leafViolations(schema: z.ZodTypeAny, path = "", top = true): string[] {
  const def = defOf(schema);
  const here = path === "" ? "(rot)" : path;
  const out: string[] = [];
  switch (def.typeName) {
    case "ZodObject": {
      const keys = def.unknownKeys ?? "strip";
      if (keys === "strip") out.push(`${here}: objektet har verken strict eller passthrough`);
      if (keys === "passthrough" && !top) out.push(`${here}: passthrough er kun tillatt på toppnivået`);
      if (def.catchall?._def?.typeName !== undefined && def.catchall._def.typeName !== "ZodNever") out.push(`${here}: catchall er ikke tillatt`);
      const shape = def.shape?.() ?? {};
      for (const [key, child] of Object.entries(shape)) out.push(...leafViolations(child, path === "" ? key : `${path}.${key}`, false));
      return out;
    }
    case "ZodEffects":
      return def.schema === undefined ? [`${here}: effekt uten skjema`] : leafViolations(def.schema, path, top);
    case "ZodOptional":
    case "ZodNullable":
      return def.innerType === undefined ? [`${here}: ${def.typeName} uten innhold`] : leafViolations(def.innerType, path, top);
    case "ZodArray": {
      if (def.maxLength === null || def.maxLength === undefined || def.maxLength.value > MAX_LEAF_ARRAY) out.push(`${here}: listen mangler et tak på høyst ${MAX_LEAF_ARRAY} elementer`);
      if (def.type !== undefined) out.push(...leafViolations(def.type, `${path}[]`, false));
      return out;
    }
    case "ZodString": {
      const checks = def.checks ?? [];
      const max = checks.find((c) => c.kind === "max");
      const shaped = checks.some((c) => c.kind === "regex" || c.kind === "datetime");
      if (max === undefined || typeof max.value !== "number" || max.value > MAX_LEAF_STRING) out.push(`${here}: strengen mangler et lengdetak på høyst ${MAX_LEAF_STRING}`);
      if (!shaped) out.push(`${here}: strengen har verken regex eller dato-form (kan bære fritekst)`);
      return out;
    }
    case "ZodNumber": {
      const checks = def.checks ?? [];
      if (!checks.some((c) => c.kind === "min") || !checks.some((c) => c.kind === "max")) out.push(`${here}: tallet mangler min og max`);
      return out;
    }
    case "ZodEnum":
    case "ZodLiteral":
    case "ZodBoolean":
      return out;
    case "ZodUnion": {
      const options = Array.isArray(def.options) ? def.options : [];
      if (options.length === 0) out.push(`${here}: union uten alternativer`);
      for (const [index, option] of options.entries()) out.push(...leafViolations(option, `${path}|${index}`, top));
      return out;
    }
    default:
      return [`${here}: skjematypen ${def.typeName ?? "(ukjent)"} er ikke tillatt (kan bære ubegrenset innhold)`];
  }
}
