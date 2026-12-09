import type { z } from "zod";

/**
 * WP-CI0: STRUKTURELL «ingen felt kan bære rått innhold»-vakt. Går gjennom et Zod-skjema (v3) og melder hvert blad som kan bære fritekst eller ubegrenset data: en streng uten regex/dato OG lengdetak, et tall uten ENDELIGE grenser,
 * en liste uten tak, en post/ukjent/any, en `.passthrough()` under toppnivået, og (fiks-runde 1, L2) en streng hvis form likevel godtar fritekst: hvert streng-blad prøves mot `FREE_TEXT_PROBES` (en setning med mellomrom, ikke-ASCII-bokstaver,
 * myk bindestrek, variasjonsvelger, tag-tegn, fullbredde-@ og -sifre), så en regex som aksepterer alt (punktum-stjerne) og den eksporterte `LabelSchema` (120 tegn fritekst) feller vakten selv om de har regex og lengdetak.
 * Brukes både på katalogens skjemaer (må gi 0 funn) og på selvtest-skjemaer (må gi funn: ellers er vakten vakuøs).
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
/** Største absolutte grense et «begrenset tall» kan ha (både min og max må være endelige og innenfor ±dette; største lovlige grense i katalogen er 1e12). */
export const MAX_LEAF_NUMBER = 1e12;

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

/**
 * Prøvestrenger et streng-blad aldri skal godta (bygd av kodepunkter ved kjøring, aldri escape-sekvenser i kilden): fritekst og alt som skjuler data eller omgår en ASCII-regel. Hvert lovlig blad (ref, kode, enum, ISO-tid, semver, aktør,
 * tenant, feilkode) har et snevert ASCII-alfabet uten mellomrom og avviser alle; `LabelSchema` og en regex som aksepterer alt godtar dem.
 */
export const FREE_TEXT_PROBES: ReadonlyArray<readonly [label: string, probe: string]> = Object.freeze([
  ["fritekst med mellomrom", "Dette er en setning, med komma og mellomrom."],
  ["to ord", "to ord"],
  ["ikke-ASCII-bokstaver", cp(0xe6, 0xf8, 0xe5)],
  ["myk bindestrek", `a${cp(0xad)}b`],
  ["bare myk bindestrek", cp(0xad)],
  ["variasjonsvelger", `a${cp(0xfe0f)}`],
  ["tag-tegn", `a${cp(0xe0041)}`],
  ["fullbredde-@", `a${cp(0xff20)}b`],
  ["fullbredde-sifre", `n${cp(0xff11, 0xff12, 0xff13, 0xff14, 0xff15, 0xff16, 0xff17, 0xff18, 0xff19)}`]
] as const);

/** Et endelig tall innenfor ±MAX_LEAF_NUMBER (NaN og ±Infinity består ikke sammenligningen). */
const boundedNumber = (value: unknown): boolean => typeof value === "number" && Math.abs(value) <= MAX_LEAF_NUMBER;

/** Navnene på prøvestrengene det YTTERSTE bladskjemaet (med eventuelle effekter/valgfri/nullable rundt) godtar; et skjema som kaster på en prøve regnes som at det godtar den (fail closed). */
function acceptedProbes(outer: z.ZodTypeAny): string[] {
  const accepted: string[] = [];
  for (const [label, probe] of FREE_TEXT_PROBES) {
    try {
      if (outer.safeParse(probe).success) accepted.push(label);
    } catch {
      accepted.push(`${label} (skjemaet kastet)`);
    }
  }
  return accepted;
}

/** `outer` er det ytterste skjemaet rundt bladet (effekt, valgfri, nullable): prøvene kjøres mot det, slik at en `superRefine` som snevrer inn bladet teller. */
export function leafViolations(schema: z.ZodTypeAny, path = "", top = true, outer: z.ZodTypeAny = schema): string[] {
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
      return def.schema === undefined ? [`${here}: effekt uten skjema`] : leafViolations(def.schema, path, top, outer);
    case "ZodOptional":
    case "ZodNullable":
      return def.innerType === undefined ? [`${here}: ${def.typeName} uten innhold`] : leafViolations(def.innerType, path, top, outer);
    case "ZodArray": {
      if (def.maxLength === null || def.maxLength === undefined || typeof def.maxLength.value !== "number" || !(def.maxLength.value <= MAX_LEAF_ARRAY)) out.push(`${here}: listen mangler et tak på høyst ${MAX_LEAF_ARRAY} elementer`);
      if (def.type !== undefined) out.push(...leafViolations(def.type, `${path}[]`, false));
      return out;
    }
    case "ZodString": {
      const checks = def.checks ?? [];
      const max = checks.find((c) => c.kind === "max");
      const shaped = checks.some((c) => c.kind === "regex" || c.kind === "datetime");
      if (max === undefined || typeof max.value !== "number" || !(max.value <= MAX_LEAF_STRING)) out.push(`${here}: strengen mangler et lengdetak på høyst ${MAX_LEAF_STRING}`);
      if (!shaped) out.push(`${here}: strengen har verken regex eller dato-form (kan bære fritekst)`);
      const accepted = acceptedProbes(outer);
      if (accepted.length > 0) out.push(`${here}: strengen godtar fritekst- eller skjulttegn-prøvene [${accepted.join(", ")}]`);
      return out;
    }
    case "ZodNumber": {
      const checks = def.checks ?? [];
      const mins = checks.filter((c) => c.kind === "min");
      const maxes = checks.filter((c) => c.kind === "max");
      if (mins.length === 0 || maxes.length === 0) out.push(`${here}: tallet mangler min og max`);
      else if (!mins.every((c) => boundedNumber(c.value)) || !maxes.every((c) => boundedNumber(c.value))) out.push(`${here}: tallets grenser må være endelige og innenfor ±${MAX_LEAF_NUMBER}`);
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
